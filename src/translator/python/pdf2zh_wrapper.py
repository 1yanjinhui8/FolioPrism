import re, sys, threading, time
from urllib.parse import urlsplit
try:
    import requests
except Exception:
    requests = None

_IMPORT_ERR = None
_pt = None
_pdf2zh_main = None
_BING_TAGGED_ERR = False
try:
    import pdf2zh.translator as _pt
    from pdf2zh.pdf2zh import main as _pdf2zh_main
except Exception as _imp_err:
    _IMPORT_ERR = _imp_err

_PLACEHOLDER_RE = re.compile(r"\{\s*v\d[\d\s]*\}")
_SENT_END_RE = re.compile(r"(?:[.!?。！？؟۔।॥]\s|[.!?。！？؟۔।॥]$|\n)")

def _fp_split_chunks(text, max_len=900):
    if not text or len(text) <= max_len:
        return [text] if text else []
    parts = []
    rest = text
    while len(rest) > max_len:
        spans = [(m.start(), m.end()) for m in _PLACEHOLDER_RE.finditer(rest[: max_len + 32])]
        def in_placeholder(pos):
            return any(a < pos < b for a, b in spans)
        win = rest[:max_len]
        cut = -1
        for m in _SENT_END_RE.finditer(win):
            pos = m.end()
            if not in_placeholder(pos):
                cut = pos
        if cut <= 0:
            sp = win.rfind(" ")
            while sp > 0 and in_placeholder(sp):
                sp = win.rfind(" ", 0, sp)
            if sp > 0:
                cut = sp + 1
        if cut <= 0:
            cut = max_len
            for a, b in spans:
                if a < cut < b:
                    cut = a if a > 0 else b
                    break
        if cut <= 0:
            cut = max_len
        parts.append(rest[:cut])
        rest = rest[cut:]
    if rest:
        parts.append(rest)
    return parts

def _patch_bing():
    if _pt is None:
        raise RuntimeError("pdf2zh.translator unavailable")
    if requests is None:
        raise RuntimeError("requests unavailable")
    orig_cls = getattr(_pt, "BingTranslator", None)
    orig_init = getattr(orig_cls, "__init__", None) if orig_cls is not None else None
    orig_do = getattr(orig_cls, "do_translate", None) if orig_cls is not None else None
    if orig_cls is None or not callable(orig_init) or not callable(orig_do):
        raise RuntimeError("BingTranslator API incompatible")
    def patched_init(self, lang_in, lang_out, model, ignore_cache=False, **kwargs):
        orig_init(self, lang_in, lang_out, model, ignore_cache=ignore_cache, **kwargs)
        self._fp_lock = threading.Lock()
        self._fp_local = threading.local()
        self._fp_auth = None
        if hasattr(self, "add_cache_impact_parameters") and callable(self.add_cache_impact_parameters):
            self.add_cache_impact_parameters("fp_chunk", 1)
        else:
            print("[FolioPrism][wrapper-patch-skipped] BingTranslator missing add_cache_impact_parameters", file=sys.stderr, flush=True)
    def _fp_session(self):
        if requests is None:
            raise RuntimeError("requests unavailable")
        sess = getattr(self._fp_local, "session", None)
        if sess is None:
            sess = requests.Session()
            self._fp_local.session = sess
        return sess
    def _fp_get_auth(self, force=False):
        with self._fp_lock:
            now = time.monotonic()
            if not force and self._fp_auth and now < self._fp_auth["exp"]:
                return self._fp_auth
            endpoint = getattr(self, "endpoint", None)
            headers = getattr(self, "headers", None)
            if not endpoint or headers is None:
                raise RuntimeError("BingTranslator missing endpoint/headers")
            try:
                sess = _fp_session(self)
                r = sess.get(endpoint, headers=headers, timeout=30)
                r.raise_for_status()
                sp = urlsplit(r.url)
                origin = f"{sp.scheme}://{sp.netloc}"
                ig_m = re.findall(r'"ig":"(.*?)"', r.text) or re.findall(r'IG:"(.*?)"', r.text)
                iid_m = re.findall(r'data-iid="(translator\.\d+)"', r.text) or re.findall(r'data-iid="(.*?)"', r.text)
                kt_m = re.findall(r"params_AbusePreventionHelper\s*=\s*\[(.*?),\"(.*?)\",", r.text)
                if not ig_m or not iid_m or not kt_m:
                    raise RuntimeError("Bing auth parse failed")
                self._fp_auth = {
                    "origin": origin,
                    "ig": ig_m[0],
                    "iid": iid_m[-1],
                    "key": kt_m[0][0],
                    "token": kt_m[0][1],
                    "cookies": sess.cookies.get_dict(),
                    "exp": now + 300.0,
                }
                return self._fp_auth
            except Exception as exc:
                global _BING_TAGGED_ERR
                _BING_TAGGED_ERR = True
                print(f"[FolioPrism][bing-auth-failed] {exc}", file=sys.stderr, flush=True)
                raise RuntimeError(f"[FolioPrism][bing-auth-failed] {exc}") from exc
    def _fp_translate_once(self, chunk, force=False):
        auth = _fp_get_auth(self, force=force)
        sess = _fp_session(self)
        if auth["cookies"]:
            sess.cookies.update(auth["cookies"])
        base_headers = getattr(self, "headers", None)
        lang_in = getattr(self, "lang_in", None)
        lang_out = getattr(self, "lang_out", None)
        if base_headers is None or lang_in is None or lang_out is None:
            raise RuntimeError("BingTranslator missing headers/lang_in/lang_out")
        headers = dict(base_headers)
        headers["Referer"] = auth["origin"] + "/translator"
        headers["Origin"] = auth["origin"]
        r = sess.post(
            f'{auth["origin"]}/ttranslatev3?isVertical=1&IG={auth["ig"]}&IID={auth["iid"]}',
            data={
                "fromLang": lang_in,
                "to": lang_out,
                "text": chunk,
                "token": auth["token"],
                "key": auth["key"],
            },
            headers=headers,
            timeout=30,
        )
        r.raise_for_status()
        data = r.json()
        tr = data[0]["translations"][0]["text"]
        if not tr:
            raise RuntimeError("Bing returned empty translation")
        return tr
    def patched_do_translate(self, text):
        if any(getattr(self, attr, None) is None for attr in ("endpoint", "headers", "lang_in", "lang_out")):
            print("[FolioPrism][wrapper-patch-skipped] BingTranslator missing expected attributes, falling back to original do_translate", file=sys.stderr, flush=True)
            return orig_do(self, text)
        chunks = _fp_split_chunks(text, 900)
        out = []
        for chunk in chunks:
            if not chunk.strip():
                out.append(chunk)
                continue
            last_err = None
            tr = ""
            for attempt in range(2):
                try:
                    tr = _fp_translate_once(self, chunk, force=(attempt > 0))
                    break
                except Exception as exc:
                    last_err = exc
            if not tr:
                global _BING_TAGGED_ERR
                _BING_TAGGED_ERR = True
                msg = str(last_err or "Bing translation failed")
                if "[FolioPrism][bing-auth-failed]" not in msg:
                    print(f"[FolioPrism][bing-translate-failed] {msg}", file=sys.stderr, flush=True)
                raise last_err or RuntimeError(f"[FolioPrism][bing-translate-failed] {msg}")
            out.append(tr)
        sep = "" if str(getattr(self, "lang_out", "") or "").lower().startswith(("zh", "ja", "ko")) else " "
        return sep.join(out)
    orig_cls.__init__ = patched_init
    orig_cls.do_translate = patched_do_translate

if __name__ == "__main__":
    if _IMPORT_ERR is not None or not callable(_pdf2zh_main):
        print(f"[FolioPrism][wrapper-failed] import error: {_IMPORT_ERR or 'main not callable'}", file=sys.stderr, flush=True)
        sys.exit(1)
    try:
        _patch_bing()
    except Exception as exc:
        print(f"[FolioPrism][wrapper-patch-skipped] {exc}", file=sys.stderr, flush=True)
    sys.argv = ["pdf2zh"] + sys.argv[1:]
    try:
        sys.exit(_pdf2zh_main())
    except SystemExit:
        raise
    except Exception as exc:
        msg = str(exc)
        if (
            not _BING_TAGGED_ERR
            and "[FolioPrism][bing-auth-failed]" not in msg
            and "[FolioPrism][bing-translate-failed]" not in msg
        ):
            print(f"[FolioPrism][wrapper-failed] {msg}", file=sys.stderr, flush=True)
        sys.exit(1)
