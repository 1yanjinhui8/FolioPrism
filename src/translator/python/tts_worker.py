import asyncio, base64, json, socket, sys, time
import aiohttp, edge_tts

try:
    from xml.sax.saxutils import escape as _xml_escape
    from edge_tts.constants import WSS_URL, WSS_HEADERS, SEC_MS_GEC_VERSION
    from edge_tts.drm import DRM
    from edge_tts.communicate import (
        _SSL_CTX,
        connect_id,
        date_to_string,
        get_headers_and_data,
        mkssml,
        remove_incompatible_characters,
        split_text_by_byte_length,
        ssml_headers_plus_data,
    )
    from edge_tts.data_classes import TTSConfig
    from edge_tts.exceptions import NoAudioReceived, UnexpectedResponse, UnknownResponse, WebSocketError
    HAS_STANDBY_WS = True
except Exception:
    HAS_STANDBY_WS = False

class SharedTCPConnector(aiohttp.TCPConnector):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._ip_penalty = {}
        self._ip_latency = {}
        self._rr = 0
    async def close(self):
        return None
    async def real_close(self):
        return await super().close()
    def mark_bad_ip(self, ip):
        if ip:
            self._ip_penalty[ip] = time.monotonic() + 30.0
    def mark_good_ip(self, ip, lat_ms=None):
        if ip:
            self._ip_penalty.pop(ip, None)
            if lat_ms is not None:
                prev = self._ip_latency.get(ip)
                self._ip_latency[ip] = lat_ms if prev is None else (prev * 0.5 + lat_ms * 0.5)
    def ip_score(self, ip):
        now = time.monotonic()
        if self._ip_penalty.get(ip, 0) > now:
            return 100000.0
        return self._ip_latency.get(ip, 500.0)
    async def _resolve_host(self, host, port, traces=None):
        res = await super()._resolve_host(host, port, traces=traces)
        if len(res) > 1:
            now = time.monotonic()
            good = [r for r in res if self._ip_penalty.get(r.get("host"), 0) <= now]
            bad = [r for r in res if self._ip_penalty.get(r.get("host"), 0) > now]
            if good:
                idx = self._rr % len(good)
                self._rr += 1
                return good[idx:] + good[:idx] + bad
        return res

async def main():
    # 优先走 IPv4，规避双栈网络中 IPv6 路由卡顿；失败时自动退回 AF_UNSPEC
    connector_v4 = SharedTCPConnector(limit=16, ttl_dns_cache=300, keepalive_timeout=60, family=socket.AF_INET)
    connector_any = SharedTCPConnector(limit=16, ttl_dns_cache=300, keepalive_timeout=60)
    tasks = {}
    shutdown_evt = asyncio.Event()
    loop = asyncio.get_running_loop()
    standby_pool = []
    STANDBY_TARGET = 4
    MAX_STANDBY_AGE = 18.0
    HEDGE_DELAY = 0.70
    refill_running = False
    session_v4 = None
    session_any = None
    if HAS_STANDBY_WS:
        timeout_cfg = aiohttp.ClientTimeout(total=None, connect=None, sock_connect=10, sock_read=60)
        session_v4 = aiohttp.ClientSession(connector=connector_v4, trust_env=True, timeout=timeout_cfg)
        session_any = aiohttp.ClientSession(connector=connector_any, trust_env=True, timeout=timeout_cfg)

    def emit(obj):
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()

    def ws_peer_ip(ws):
        try:
            tr = getattr(getattr(ws, "_writer", None), "transport", None)
            if tr is None:
                tr = getattr(getattr(getattr(ws, "_response", None), "connection", None), "transport", None)
            peer = tr.get_extra_info("peername") if tr else None
            return peer[0] if peer else None
        except Exception:
            return None

    async def warm_dns():
        try:
            await loop.getaddrinfo("speech.platform.bing.com", 443, family=socket.AF_INET, type=socket.SOCK_STREAM)
        except Exception:
            pass

    async def close_ws_quiet(ws):
        if ws is None:
            return
        try:
            await ws.close()
        except Exception:
            pass

    async def open_ws(use_any=False):
        sess = session_any if use_any else session_v4
        for attempt in range(2):
            try:
                return await sess.ws_connect(
                    f"{WSS_URL}&ConnectionId={connect_id()}"
                    f"&Sec-MS-GEC={DRM.generate_sec_ms_gec()}"
                    f"&Sec-MS-GEC-Version={SEC_MS_GEC_VERSION}",
                    compress=15,
                    headers=DRM.headers_with_muid(WSS_HEADERS),
                    ssl=_SSL_CTX,
                )
            except aiohttp.ClientResponseError as e:
                if e.status == 403 and attempt == 0:
                    DRM.handle_client_response_error(e)
                    continue
                raise

    async def prune_standby():
        now = time.monotonic()
        alive = []
        to_close = []
        for ws, opened_at in standby_pool:
            if not ws.closed and (now - opened_at) < MAX_STANDBY_AGE:
                alive.append((ws, opened_at))
            else:
                to_close.append(ws)
        standby_pool[:] = alive
        for ws in to_close:
            await close_ws_quiet(ws)

    async def refill_standby():
        nonlocal refill_running
        if not HAS_STANDBY_WS or refill_running or shutdown_evt.is_set():
            return
        refill_running = True
        try:
            await prune_standby()
            needed = STANDBY_TARGET - len(standby_pool)
            if needed > 0 and not shutdown_evt.is_set():
                async def open_one():
                    try:
                        ws = await open_ws(use_any=False)
                    except aiohttp.ClientConnectorError:
                        ws = await open_ws(use_any=True)
                    if shutdown_evt.is_set():
                        await close_ws_quiet(ws)
                        return
                    standby_pool.append((ws, time.monotonic()))
                await asyncio.gather(*(open_one() for _ in range(needed)), return_exceptions=True)
        finally:
            refill_running = False

    def schedule_refill():
        if HAS_STANDBY_WS and not shutdown_evt.is_set() and not refill_running:
            asyncio.create_task(refill_standby())

    async def standby_keeper():
        if not HAS_STANDBY_WS:
            return
        schedule_refill()
        while not shutdown_evt.is_set():
            try:
                await asyncio.wait_for(shutdown_evt.wait(), timeout=10.0)
                break
            except asyncio.TimeoutError:
                await prune_standby()
                if len(standby_pool) < STANDBY_TARGET:
                    schedule_refill()

    async def checkout_ws(avoid_ip=None):
        now = time.monotonic()
        alive = []
        to_close = []
        for ws, opened_at in standby_pool:
            if ws.closed or (now - opened_at) >= MAX_STANDBY_AGE:
                to_close.append(ws)
            else:
                alive.append((ws, opened_at))
        standby_pool[:] = alive
        best_idx = -1
        best_score = 1e12
        for i, (ws, _) in enumerate(standby_pool):
            ip = ws_peer_ip(ws)
            if avoid_ip and ip == avoid_ip:
                continue
            sc = connector_v4.ip_score(ip)
            if sc < best_score:
                best_score = sc
                best_idx = i
        if best_idx < 0 and standby_pool:
            best_idx = len(standby_pool) - 1
        picked = standby_pool.pop(best_idx)[0] if best_idx >= 0 else None
        schedule_refill()
        try:
            for ws in to_close:
                await close_ws_quiet(ws)
        except BaseException:
            if picked is not None:
                await close_ws_quiet(picked)
            raise
        return picked, (picked is not None)

    def parse_ws_msg(msg):
        if msg.type == aiohttp.WSMsgType.TEXT:
            encoded_data = msg.data.encode("utf-8")
            parameters, _ = get_headers_and_data(encoded_data, encoded_data.find(b"\r\n\r\n"))
            p = parameters.get(b"Path", None)
            if p == b"turn.end":
                return ("end", None)
            if p not in (b"response", b"turn.start", b"audio.metadata"):
                raise UnknownResponse("Unknown path received")
            return ("meta", None)
        if msg.type == aiohttp.WSMsgType.BINARY:
            if len(msg.data) < 2:
                raise UnexpectedResponse("We received a binary message, but it is missing the header length.")
            header_length = int.from_bytes(msg.data[:2], "big")
            if header_length > len(msg.data):
                raise UnexpectedResponse("The header length is greater than the length of the data.")
            parameters, data = get_headers_and_data(msg.data, header_length)
            if parameters.get(b"Path") != b"audio":
                raise UnexpectedResponse("Received binary message, but the path is not audio.")
            content_type = parameters.get(b"Content-Type", None)
            if content_type not in (b"audio/mpeg", None):
                raise UnexpectedResponse("Received binary message, but with an unexpected Content-Type.")
            if content_type is None:
                if len(data) == 0:
                    return ("meta", None)
                raise UnexpectedResponse("Received binary message with no Content-Type, but with data.")
            if len(data) == 0:
                raise UnexpectedResponse("Received binary message, but it is missing the audio data.")
            return ("audio", data)
        if msg.type == aiohttp.WSMsgType.ERROR:
            raise WebSocketError(msg.data if msg.data else "Unknown error")
        if msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.CLOSING):
            return ("closed", None)
        return ("meta", None)

    async def open_or_checkout(avoid_ip=None):
        ws, from_pool = await checkout_ws(avoid_ip=avoid_ip)
        if ws is not None:
            return ws, from_pool
        try:
            return await open_ws(use_any=False), False
        except aiohttp.ClientConnectorError:
            return await open_ws(use_any=True), False

    async def start_and_get_first(ws, tc, part_bytes, timeout_s):
        t0 = time.monotonic()
        cfg_json = json.dumps({"context": {"synthesis": {"audio": {"metadataoptions": {"sentenceBoundaryEnabled": "true", "wordBoundaryEnabled": "false"}, "outputFormat": "audio-24khz-48kbitrate-mono-mp3"}}}})
        await ws.send_str(
            f"X-Timestamp:{date_to_string()}\r\n"
            "Content-Type:application/json; charset=utf-8\r\n"
            "Path:speech.config\r\n\r\n"
            + cfg_json + "\r\n"
        )
        await ws.send_str(
            ssml_headers_plus_data(
                connect_id(),
                date_to_string(),
                mkssml(tc, part_bytes),
            )
        )
        while True:
            msg = await ws.receive(timeout=timeout_s)
            kind, data = parse_ws_msg(msg)
            if kind == "audio":
                lat_ms = (time.monotonic() - t0) * 1000.0
                return ws, data, lat_ms
            if kind == "end":
                raise NoAudioReceived("No audio was received. Please verify that your parameters are correct.")
            if kind == "closed":
                raise WebSocketError("WebSocket closed before audio")

    async def continue_ws_stream(job_id, ws):
        while True:
            msg = await ws.receive(timeout=60.0)
            kind, data = parse_ws_msg(msg)
            if kind == "audio":
                emit({"type": "chunk", "id": job_id, "data": base64.b64encode(data).decode("ascii")})
            elif kind in ("end", "closed"):
                break

    async def run_with_connector(job_id, text, voice, rate, conn):
        got_audio = False
        comm = edge_tts.Communicate(text, voice, rate=rate, connector=conn)
        async for msg in comm.stream():
            if msg.get("type") == "audio":
                data = msg.get("data")
                if data:
                    got_audio = True
                    emit({"type": "chunk", "id": job_id, "data": base64.b64encode(data).decode("ascii")})
        return got_audio

    async def stream_part_hedged(job_id, tc, part_bytes, speakable, can_hedge):
        async def run_probe(avoid_ip, timeout_s, ip_box=None):
            ws, _ = await open_or_checkout(avoid_ip=avoid_ip)
            ip = ws_peer_ip(ws)
            if ip_box is not None:
                ip_box[0] = ip
            try:
                res = await start_and_get_first(ws, tc, part_bytes, timeout_s)
                connector_v4.mark_good_ip(ip, res[2])
                return res
            except asyncio.CancelledError:
                await close_ws_quiet(ws)
                raise
            except Exception as e:
                if speakable or not isinstance(e, NoAudioReceived):
                    connector_v4.mark_bad_ip(ip)
                await close_ws_quiet(ws)
                raise

        ip1_box = [None]
        t1 = asyncio.create_task(run_probe(None, 4.0 if can_hedge else 8.0, ip1_box))
        t2 = None
        t3 = None
        win_ws = None
        first_chunk = None
        try:
            if not can_hedge:
                win_ws, first_chunk, _ = await t1
            else:
                done, _ = await asyncio.wait({t1}, timeout=HEDGE_DELAY)
                if t1 in done and not t1.cancelled() and t1.exception() is None:
                    win_ws, first_chunk, _ = t1.result()
                else:
                    t2 = asyncio.create_task(run_probe(ip1_box[0], 4.0))
                    pending = {t2} if t1 in done else {t1, t2}
                    last_err = t1.exception() if (t1 in done and not t1.cancelled()) else None
                    while pending:
                        done2, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                        for d in done2:
                            if not d.cancelled() and d.exception() is None:
                                win_ws, first_chunk, _ = d.result()
                                break
                            elif not d.cancelled():
                                last_err = d.exception()
                        if win_ws is not None:
                            break
                    if win_ws is None:
                        # 若两路并发均偶发失败（如边缘节点抖动），再做一次全新直连兜底
                        t3 = asyncio.create_task(run_probe(None, 8.0))
                        win_ws, first_chunk, _ = await t3
        finally:
            for task in (t1, t2, t3):
                if task is None:
                    continue
                if not task.done():
                    task.cancel()
                    try:
                        await task
                    except BaseException:
                        pass
                elif not task.cancelled() and task.exception() is None:
                    try:
                        cand_ws = task.result()[0]
                        if cand_ws is not win_ws:
                            await close_ws_quiet(cand_ws)
                    except Exception:
                        pass
        try:
            emit({"type": "chunk", "id": job_id, "data": base64.b64encode(first_chunk).decode("ascii")})
            await continue_ws_stream(job_id, win_ws)
        finally:
            await close_ws_quiet(win_ws)

    async def run_standby_synth(job_id, text, voice, rate):
        tc = TTSConfig(voice, rate, "+0%", "+0Hz", "SentenceBoundary")
        parts = list(split_text_by_byte_length(_xml_escape(remove_incompatible_characters(text)), 4096))
        speakable = any(ch.isalnum() for ch in text)
        got_audio = False
        for idx, part in enumerate(parts):
            await stream_part_hedged(job_id, tc, part, speakable, (not got_audio and speakable))
            got_audio = True
        return got_audio

    async def run_synth(job_id, text, voice, rate):
        try:
            if HAS_STANDBY_WS:
                got_audio = await run_standby_synth(job_id, text, voice, rate)
            else:
                try:
                    got_audio = await run_with_connector(job_id, text, voice, rate, connector_v4)
                except aiohttp.ClientConnectorError:
                    got_audio = await run_with_connector(job_id, text, voice, rate, connector_any)
            if not got_audio:
                emit({"type": "error", "id": job_id, "error": "没有生成音频"})
            else:
                emit({"type": "end", "id": job_id})
        except asyncio.CancelledError:
            pass
        except Exception as e:
            emit({"type": "error", "id": job_id, "error": str(e)})
        finally:
            tasks.pop(job_id, None)

    def handle_cmd(cmd):
        t = cmd.get("type")
        jid = cmd.get("id")
        if t == "synth":
            text = cmd.get("text", "")
            voice = cmd.get("voice", "en-US-AriaNeural")
            rate = cmd.get("rate", "+0%")
            tasks[jid] = asyncio.create_task(run_synth(jid, text, voice, rate))
        elif t == "cancel":
            task = tasks.pop(jid, None)
            if task:
                task.cancel()
        elif t == "ping":
            emit({"type": "pong", "id": jid})

    def read_stdin():
        try:
            while True:
                raw = sys.stdin.readline()
                if not raw:
                    break
                line = raw.strip()
                if not line:
                    continue
                try:
                    cmd = json.loads(line)
                except Exception:
                    continue
                loop.call_soon_threadsafe(handle_cmd, cmd)
        finally:
            loop.call_soon_threadsafe(shutdown_evt.set)

    emit({"type": "ready"})
    asyncio.create_task(warm_dns())
    keeper_task = asyncio.create_task(standby_keeper())
    reader_fut = loop.run_in_executor(None, read_stdin)
    await shutdown_evt.wait()
    keeper_task.cancel()
    for t in list(tasks.values()):
        t.cancel()
    for ws, _ in standby_pool:
        await close_ws_quiet(ws)
    standby_pool.clear()
    try:
        await reader_fut
    except Exception:
        pass
    if session_v4 is not None:
        await session_v4.close()
    if session_any is not None:
        await session_any.close()
    await connector_v4.real_close()
    await connector_any.real_close()

asyncio.run(main())
