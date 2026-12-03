/* StoryWeaver / StickyBoard – direct join links and QR codes.
   Needs qr.js (qrcode-generator by Kazuhiko Arase, MIT) loaded first.
   Link format: <page>#CODE  (also accepts #join=CODE). "#teacher" is never a code. */
(function(){
  const CODE_RE = /^[A-Z0-9]{2,12}$/;

  function codeFromHash(){
    let h = decodeURIComponent((location.hash || "").slice(1)).trim();
    if (/^join=/i.test(h)) h = h.slice(5);
    h = h.toUpperCase().replace(/\s+/g, "");
    if (!h || h === "TEACHER" || !CODE_RE.test(h)) return null;
    return h;
  }
  function clearHash(){
    if (location.hash && history.replaceState) history.replaceState(null, "", location.pathname + location.search);
  }
  function link(code){ return location.origin + location.pathname + "#" + encodeURIComponent(code); }

  function qrSvg(text, opts){
    opts = opts || {};
    const qr = qrcode(0, "M"); qr.addData(text); qr.make();
    const n = qr.getModuleCount(), q = 4, size = n + q * 2;
    let d = "";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + q} ${r + q}h1v1h-1z`;
    const px = opts.px ? ` width="${opts.px}" height="${opts.px}"` : "";
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}"${px} shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
  }

  async function copy(text){
    try { await navigator.clipboard.writeText(text); return true; }
    catch(e){
      const t = document.createElement("textarea"); t.value = text; t.style.position = "fixed"; t.style.opacity = "0";
      document.body.appendChild(t); t.select(); let ok = false; try { ok = document.execCommand("copy"); } catch(_){}
      t.remove(); return ok;
    }
  }

  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

  function ensureModal(){
    let m = document.getElementById("qrModal"); if (m) return m;
    const css = document.createElement("style");
    css.textContent = `
#qrModal{position:fixed;inset:0;z-index:90;background:rgba(20,22,28,.6);display:flex;align-items:center;justify-content:center;padding:16px}
#qrModal.hidden{display:none}
#qrModal .qbox{background:#fff;color:#1f2430;border-radius:16px;padding:22px 26px;max-width:min(560px,96vw);max-height:96vh;overflow:auto;text-align:center;font-family:system-ui,sans-serif;box-shadow:0 20px 60px rgba(0,0,0,.3)}
#qrModal .qt{font-weight:700;font-size:20px}
#qrModal .qs{color:#5b6472;margin-top:2px}
#qrModal .qimg svg{width:min(380px,70vh,80vw);height:auto;display:block;margin:14px auto 6px}
#qrModal .qc{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:40px;font-weight:800;letter-spacing:.15em}
#qrModal .qu{font-size:13px;color:#5b6472;word-break:break-all;margin:4px 0 14px}
#qrModal .qbtns{display:flex;gap:8px;justify-content:center;flex-wrap:wrap}
#qrModal button{font:inherit;padding:7px 12px;border-radius:8px;border:1px solid #d6d9e0;background:#f7f7f9;cursor:pointer}
#qrModal button:hover{background:#eef0f4}`;
    document.head.appendChild(css);
    m = document.createElement("div"); m.id = "qrModal"; m.className = "hidden";
    m.innerHTML = `<div class="qbox"><div class="qt"></div><div class="qs"></div><div class="qimg"></div><div class="qc"></div><div class="qu"></div>
      <div class="qbtns"><button data-q="copy">🔗 Copy link</button><button data-q="png">⬇ Save picture</button><button data-q="close">Close</button></div></div>`;
    document.body.appendChild(m);
    m.addEventListener("click", e => { if (e.target === m) hide(); });
    document.addEventListener("keydown", e => { if (e.key === "Escape" && !m.classList.contains("hidden")) hide(); });
    m.querySelector('[data-q="close"]').onclick = hide;
    return m;
  }
  function hide(){ const m = document.getElementById("qrModal"); if (m) m.classList.add("hidden"); }

  function savePng(svg, name){
    const img = new Image(), px = 1024;
    img.onload = () => {
      const c = document.createElement("canvas"); c.width = c.height = px;
      const g = c.getContext("2d"); g.imageSmoothingEnabled = false; g.drawImage(img, 0, 0, px, px);
      c.toBlob(b => { const a = document.createElement("a"); a.href = URL.createObjectURL(b); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000); });
    };
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }

  /* show({title, sub, code, toast}) */
  function show(o){
    const m = ensureModal(), url = link(o.code), svg = qrSvg(url);
    m.querySelector(".qt").textContent = o.title || "";
    m.querySelector(".qs").textContent = o.sub || "";
    m.querySelector(".qs").style.display = o.sub ? "" : "none";
    m.querySelector(".qimg").innerHTML = svg;
    m.querySelector(".qc").textContent = o.code;
    m.querySelector(".qu").textContent = url;
    m.querySelector('[data-q="copy"]').onclick = async () => { const ok = await copy(url); (o.toast || alert)(ok ? "Link copied" : "Could not copy – select the link and copy it."); };
    m.querySelector('[data-q="png"]').onclick = () => savePng(svg, `QR-${o.code}.png`);
    m.classList.remove("hidden");
  }

  async function copyLink(code, toast){ const ok = await copy(link(code)); (toast || alert)(ok ? "Link copied: " + link(code) : "Could not copy the link."); }

  window.SW_SHARE = { codeFromHash, clearHash, link, qrSvg, copy, copyLink, show, hide, esc };
})();
