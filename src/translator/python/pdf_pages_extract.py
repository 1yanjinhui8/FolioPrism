import fitz, json, re, sys
_CJK_RE = re.compile(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]")
_END_RE = re.compile(r"[.!?。！？:：\u201d\u2019\x22\x27)\]）]$")
_BULLET_RE = re.compile(r"^(?:[•▪◦●‣]|-\s+)")

def _join_lines(parts):
    out = ""
    for raw in parts:
        s = re.sub(r"\s+", " ", str(raw or "")).strip()
        if not s:
            continue
        if not out:
            out = s
            continue
        if len(out) >= 2 and out.endswith("-") and out[-2].isalpha() and out[-2].isascii() and s[0].isalpha() and s[0].isascii():
            out = out[:-1] + s
        elif _CJK_RE.search(out[-1]) or _CJK_RE.search(s[0]):
            out += s
        else:
            out += " " + s
    return re.sub(r"\s+", " ", out).strip()

def _xy_sort(items, min_gap_y, min_gap_x):
    if len(items) <= 1:
        return list(items)
    by_y = sorted(items, key=lambda it: (round(it["y0"], 1), round(it["x0"], 1)))
    y_groups = []
    cur = [by_y[0]]
    max_y1 = by_y[0]["y1"]
    for it in by_y[1:]:
        if it["y0"] - max_y1 >= min_gap_y:
            y_groups.append(cur)
            cur = [it]
            max_y1 = it["y1"]
        else:
            cur.append(it)
            if it["y1"] > max_y1:
                max_y1 = it["y1"]
    y_groups.append(cur)
    if len(y_groups) >= 2:
        out = []
        for g in y_groups:
            out.extend(_xy_sort(g, min_gap_y, min_gap_x))
        return out
    by_x = sorted(items, key=lambda it: (round(it["x0"], 1), round(it["y0"], 1)))
    x_groups = []
    cur = [by_x[0]]
    max_x1 = by_x[0]["x1"]
    for it in by_x[1:]:
        if it["x0"] - max_x1 >= min_gap_x:
            x_groups.append(cur)
            cur = [it]
            max_x1 = it["x1"]
        else:
            cur.append(it)
            if it["x1"] > max_x1:
                max_x1 = it["x1"]
    x_groups.append(cur)
    if len(x_groups) >= 2:
        out = []
        for g in x_groups:
            out.extend(_xy_sort(g, min_gap_y, min_gap_x))
        return out
    return by_y

def _extract_pages(path):
    doc = fitz.open(path)
    pages = []
    for p_idx, page in enumerate(doc):
        page_h = float(page.rect.height or 800.0)
        p_dict = page.get_text("dict", sort=False)
        sizes = []
        raw_blocks = p_dict.get("blocks", [])
        for blk in raw_blocks:
            if blk.get("type") != 0:
                continue
            for ln in blk.get("lines", []):
                for sp in ln.get("spans", []):
                    if sp.get("text", "").strip() and sp.get("size", 0) > 0:
                        sizes.append(float(sp["size"]))
        if sizes:
            sizes.sort()
            median_size = sizes[len(sizes) // 2]
        else:
            median_size = 10.0

        items = []
        for blk in raw_blocks:
            if blk.get("type") != 0:
                continue
            lines = []
            for ln in blk.get("lines", []):
                txt = "".join(sp.get("text", "") for sp in ln.get("spans", []))
                clean_txt = re.sub(r"\s+", " ", txt).strip()
                if not clean_txt:
                    continue
                sp_sizes = [float(sp.get("size", median_size)) for sp in ln.get("spans", []) if sp.get("text", "").strip() and sp.get("size", 0) > 0]
                line_size = max(sp_sizes) if sp_sizes else median_size
                bbox = ln.get("bbox", blk.get("bbox", (0, 0, 0, 0)))
                lines.append({
                    "x0": float(bbox[0]), "y0": float(bbox[1]),
                    "x1": float(bbox[2]), "y1": float(bbox[3]),
                    "text": clean_txt, "size": line_size
                })
            if not lines:
                continue
            block_min_x0 = min(l["x0"] for l in lines)
            cur = []
            def _flush_cur():
                if not cur:
                    return
                joined = _join_lines([x["text"] for x in cur])
                if not joined:
                    cur.clear()
                    return
                y0 = min(x["y0"] for x in cur)
                y1 = max(x["y1"] for x in cur)
                cy = (y0 + y1) * 0.5
                if len(joined) <= 2 and not _CJK_RE.search(joined) and (cy < page_h * 0.03 or cy > page_h * 0.97):
                    cur.clear()
                    return
                avg_sz = sum(x["size"] for x in cur) / len(cur)
                items.append({
                    "x0": min(x["x0"] for x in cur),
                    "y0": y0,
                    "x1": max(x["x1"] for x in cur),
                    "y1": y1,
                    "size": avg_sz,
                    "text": joined,
                })
                cur.clear()
            for l in lines:
                if cur:
                    prev = cur[-1]
                    prev_h = max(1.0, prev["y1"] - prev["y0"])
                    line_h = max(1.0, l["y1"] - l["y0"])
                    gap = l["y0"] - prev["y1"]
                    indented = (l["x0"] - block_min_x0 > median_size * 0.8) and bool(_END_RE.search(prev["text"].rstrip()))
                    is_bullet = bool(_BULLET_RE.match(l["text"].lstrip()))
                    size_jump = abs(l["size"] - prev["size"]) >= median_size * 0.15
                    if gap > max(prev_h, line_h) * 0.45 or gap > median_size * 0.65 or indented or is_bullet or size_jump:
                        _flush_cur()
                cur.append(l)
            _flush_cur()

        drop_indices = set()
        for i, cap in enumerate(items):
            t = cap["text"].strip()
            if len(t) == 1 and "A" <= t <= "Z" and cap["size"] >= median_size * 1.5:
                best_j = -1
                best_dx = 1e9
                for j, other in enumerate(items):
                    if j == i or j in drop_indices or not other["text"]:
                        continue
                    ch0 = other["text"][0]
                    if not ("a" <= ch0 <= "z"):
                        continue
                    v_overlap = min(cap["y1"], other["y1"]) - max(cap["y0"], other["y0"])
                    if v_overlap <= 0 and abs(other["y0"] - cap["y0"]) > median_size * 1.5:
                        continue
                    dx = other["x0"] - cap["x1"]
                    if -median_size * 0.5 <= dx <= median_size * 2.5 and dx < best_dx:
                        best_dx = dx
                        best_j = j
                if best_j >= 0:
                    target = items[best_j]
                    target["text"] = t + target["text"]
                    target["x0"] = min(target["x0"], cap["x0"])
                    target["y0"] = min(target["y0"], cap["y0"])
                    drop_indices.add(i)
        items = [it for idx, it in enumerate(items) if idx not in drop_indices]

        items = _xy_sort(items, max(6.0, median_size * 0.85), max(5.0, median_size * 0.55))

        merged = []
        for it in items:
            if merged:
                prev = merged[-1]
                overlap_x = min(prev["x1"], it["x1"]) - max(prev["x0"], it["x0"])
                min_w = max(1.0, min(prev["x1"] - prev["x0"], it["x1"] - it["x0"]))
                same_col = abs(it["x0"] - prev["x0"]) <= median_size * 2.5 or (overlap_x / min_w > 0.5)
                same_size = abs(it["size"] - prev["size"]) <= median_size * 0.25
                gap = it["y0"] - prev["y1"]
                prev_open = (not _END_RE.search(prev["text"].rstrip())) or prev["text"].rstrip().endswith("-")
                prev_not_heading = prev["size"] < median_size * 1.25
                not_bullet = not _BULLET_RE.match(it["text"].lstrip())
                if same_col and same_size and (-median_size * 0.3 <= gap <= median_size * 1.5) and prev_open and prev_not_heading and not_bullet:
                    prev["text"] = _join_lines([prev["text"], it["text"]])
                    prev["x0"] = min(prev["x0"], it["x0"])
                    prev["x1"] = max(prev["x1"], it["x1"])
                    prev["y1"] = max(prev["y1"], it["y1"])
                    continue
            merged.append(it)

        blocks = []
        for it in merged:
            txt = it["text"].strip()
            if not txt:
                continue
            kind = "heading" if (it["size"] >= median_size * 1.25 and len(txt) < 180) else "paragraph"
            blocks.append({"id": f"p{p_idx + 1}-b{len(blocks)}", "kind": kind, "text": txt})
        pages.append({"page": p_idx + 1, "blocks": blocks})
    return pages

print(json.dumps(_extract_pages(sys.argv[1]), ensure_ascii=False))
