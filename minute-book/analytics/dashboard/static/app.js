// OpenTin Workspace. Small, dependency-free helpers; every page works without them.
// Text always goes in via textContent, never innerHTML.
(function () {
  if(!document.body.hasAttribute('data-os-analytics')){
    try{const theme=localStorage.getItem('opentin-theme');if(['light','dark'].includes(theme))document.documentElement.dataset.theme=theme;}catch{/* Private window. */}
  }
  document.querySelectorAll('form[data-confirm]').forEach(form=>form.addEventListener('submit',event=>{
    if(!window.confirm(form.dataset.confirm))event.preventDefault();
  }));
  const tip = document.getElementById("tip");

  function place(x, y) {
    const pad = 12;
    const r = tip.getBoundingClientRect();
    let left = x + pad;
    let top = y + pad;
    if (left + r.width > window.innerWidth - 8) left = x - r.width - pad;
    if (top + r.height > window.innerHeight - 8) top = y - r.height - pad;
    tip.style.left = Math.max(8, left) + "px";
    tip.style.top = Math.max(8, top) + "px";
  }

  function show(value, label, x, y) {
    tip.replaceChildren();
    if (value) {
      const strong = document.createElement("strong");
      strong.textContent = value;
      tip.appendChild(strong);
    }
    if (label) tip.appendChild(document.createTextNode(label));
    tip.hidden = false;
    place(x, y);
  }

  function hide() { tip.hidden = true; }

  // Anything with data-tip: rows, provenance, info links.
  document.querySelectorAll("[data-tip]").forEach((el) => {
    const text = el.getAttribute("data-tip");
    el.addEventListener("pointermove", (e) => { e.stopPropagation(); show(null, text, e.clientX, e.clientY); });
    el.addEventListener("pointerleave", hide);
    el.addEventListener("focus", () => {
      const r = el.getBoundingClientRect();
      show(null, text, r.left + r.width / 2, r.bottom);
    });
    el.addEventListener("blur", hide);
  });

  // Charts: hover or arrow keys pick a day. Columns light up; lines move a crosshair.
  document.querySelectorAll("svg.chart[data-points]").forEach((svg) => {
    const points = JSON.parse(svg.getAttribute("data-points"));
    const series = svg.getAttribute("data-series");
    const cols = [...svg.querySelectorAll(".col")];
    const cross = svg.querySelector(".crosshair");
    const dot = svg.querySelector(".hoverdot");
    let index = points.length - 1;

    function select(i, clientX, clientY) {
      index = Math.max(0, Math.min(points.length - 1, i));
      const [x, y, day, value] = points[index];
      svg.classList.add("is-hover");
      cols.forEach((c, k) => c.classList.toggle("is-hot", k === index));
      if (cross) { cross.setAttribute("x1", x); cross.setAttribute("x2", x); }
      if (dot) { dot.setAttribute("cx", x); dot.setAttribute("cy", y); }
      if (clientX === undefined) {
        const ctm = svg.getScreenCTM();
        clientX = ctm.a * x + ctm.e;
        clientY = ctm.d * y + ctm.f;
      }
      show(value, series + " · " + day, clientX, clientY);
    }

    function nearest(clientX) {
      const pt = svg.createSVGPoint();
      pt.x = clientX;
      pt.y = 0;
      const x = pt.matrixTransform(svg.getScreenCTM().inverse()).x;
      let best = 0;
      points.forEach((p, i) => { if (Math.abs(p[0] - x) < Math.abs(points[best][0] - x)) best = i; });
      return best;
    }

    function leave() {
      svg.classList.remove("is-hover");
      cols.forEach((c) => c.classList.remove("is-hot"));
      if (dot) dot.setAttribute("cx", -10);
      hide();
    }

    svg.addEventListener("pointermove", (e) => select(nearest(e.clientX), e.clientX, e.clientY));
    svg.addEventListener("pointerleave", leave);
    svg.addEventListener("focus", () => select(index));
    svg.addEventListener("blur", leave);
    svg.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft") { select(index - 1); e.preventDefault(); }
      if (e.key === "ArrowRight") { select(index + 1); e.preventDefault(); }
      if (e.key === "Home") { select(0); e.preventDefault(); }
      if (e.key === "End") { select(points.length - 1); e.preventDefault(); }
    });
  });

  // Quick search: Ctrl+K (or Cmd+K) jumps to the box; picking a result opens it.
  const quick = document.getElementById("quick");
  if (quick) {
    const options = [...document.querySelectorAll("#quick-list option")];
    const go = (exactOnly) => {
      const q = quick.value.trim().toLowerCase();
      if (!q) return;
      const hit = options.find((o) => o.value.toLowerCase() === q)
        || (!exactOnly && options.find((o) => o.value.toLowerCase().startsWith(q)))
        || (!exactOnly && options.find((o) => o.value.toLowerCase().includes(q)));
      if (hit) window.location.href = hit.dataset.href;
    };
    quick.addEventListener("change", () => go(true));
    quick.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); go(false); } });
    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); quick.focus(); quick.select(); }
    });
  }

  // Create menu: closes on Escape or a click outside.
  document.querySelectorAll("details.create").forEach((menu) => {
    document.addEventListener("click", (e) => { if (menu.open && !menu.contains(e.target)) menu.open = false; });
    menu.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && menu.open) { menu.open = false; menu.querySelector("summary").focus(); }
    });
  });

  // Theme: follows the system until the button is used; the choice is remembered on this computer.
  const themeBtn = document.querySelector("[data-theme-toggle]");
  if (themeBtn) {
    themeBtn.addEventListener("click", () => {
      const root = document.documentElement;
      const dark = root.dataset.theme ? root.dataset.theme === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
      root.dataset.theme = dark ? "light" : "dark";
      try { localStorage.setItem("opentin-theme", root.dataset.theme); } catch (e) { /* private window */ }
    });
  }

  // Copy buttons (DNS records).
  document.querySelectorAll("[data-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const label = btn.lastChild;
      try {
        await navigator.clipboard.writeText(btn.dataset.copy);
        const old = label.textContent;
        label.textContent = " Copied";
        setTimeout(() => { label.textContent = old; }, 1600);
      } catch (e) { /* clipboard blocked: the value is still selectable */ }
    });
  });

  // Character counters for subject and preview text.
  document.querySelectorAll("[data-count-for]").forEach((counter) => {
    const input = document.getElementById(counter.dataset.countFor);
    const limit = Number(counter.dataset.limit);
    if (!input) return;
    const update = () => {
      const n = input.value.length;
      counter.textContent = n + " / " + limit;
      counter.classList.toggle("is-over", n > limit);
    };
    input.addEventListener("input", update);
    update();
  });

  // Desktop / phone preview width.
  document.querySelectorAll("[data-preview]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sheet = btn.closest(".sheet");
      const frame = sheet && sheet.querySelector("[data-preview-frame]");
      if (!frame) return;
      frame.classList.toggle("is-phone", btn.dataset.preview === "phone");
      sheet.querySelectorAll("[data-preview]").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      const view = document.querySelector("input[name=view]");
      if (view) view.value = btn.dataset.preview;
    });
  });

  // Product picker filter.
  document.querySelectorAll("[data-filter]").forEach((input) => {
    const list = document.querySelector(input.dataset.filter);
    input.addEventListener("input", () => {
      const q = input.value.trim().toLowerCase();
      list.querySelectorAll("label[data-name]").forEach((row) => { row.hidden = q && !row.dataset.name.includes(q); });
    });
  });

  // The approval gate: the send button arms letter by letter as SEND is typed, once Approve is ticked.
  // This is only a hint; the server re-checks everything.
  document.querySelectorAll("[data-gate]").forEach((form) => {
    const box = form.querySelector("[data-gate-approve]");
    const word = form.querySelector("[data-gate-word]");
    const button = form.querySelector("[data-gate-button]");
    if (!box || !word || !button || box.disabled) return;
    const update = () => {
      const typed = word.value.toUpperCase();
      let match = 0;
      while (match < Math.min(typed.length, 4) && typed[match] === "SEND"[match]) match += 1;
      const armed = !document.body.hasAttribute('data-os-analytics') && box.checked && word.value === "SEND";
      button.style.setProperty("--armed", box.checked ? String(match / 4) : "0");
      button.classList.toggle("is-armed", armed);
      button.disabled = !armed;
    };
    box.addEventListener("change", update);
    word.addEventListener("input", update);
    update();
  });
})();

// Automation builder: drag a block from the palette onto a + (or pick a block, then click a +).
(function () {
  const form = document.querySelector("[data-flow-form]");
  if (!form) return;
  const zones = [...form.querySelectorAll(".adder[data-drop]")];
  let picked = null;

  function place(kind, zone) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = "action";
    input.value = "add:" + kind + ":" + zone.dataset.drop;
    form.appendChild(input);
    form.submit();
  }

  function arm(on) {
    zones.forEach((z) => z.classList.toggle("is-armed", on));
  }

  form.querySelectorAll(".palette-item").forEach((item) => {
    item.addEventListener("dragstart", (e) => {
      e.dataTransfer.setData("text/plain", item.dataset.kind);
      e.dataTransfer.effectAllowed = "copy";
      arm(true);
    });
    item.addEventListener("dragend", () => arm(false));
    const pick = () => {
      const same = picked === item;
      form.querySelectorAll(".palette-item").forEach((i) => i.classList.remove("is-picked"));
      picked = same ? null : item;
      if (picked) picked.classList.add("is-picked");
      arm(Boolean(picked));
    };
    item.addEventListener("click", pick);
    item.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); } });
  });

  zones.forEach((zone) => {
    zone.addEventListener("dragover", (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; zone.classList.add("is-over"); });
    zone.addEventListener("dragleave", () => zone.classList.remove("is-over"));
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      const kind = e.dataTransfer.getData("text/plain");
      if (kind) place(kind, zone);
    });
    zone.querySelector("summary").addEventListener("click", (e) => {
      if (picked) { e.preventDefault(); place(picked.dataset.kind, zone); }
    });
  });
})();
