/* Pathworks CRM: drag-and-drop automation builder (and the segment rule editor).
   Drag a block from the palette onto any "+" (also inside Yes/No branches), drag steps to move them,
   or click a "+" to pick a block from a menu (keyboard friendly). Click a step to edit it on the right. */
(function () {
  "use strict";
  const CRM = window.CRM;
  const el = CRM.el;

  const BLOCKS = [
    { action: "send_email", label: "Send email", kind: "send", help: "Emails the contact. Consent is checked at the moment it sends." },
    { action: "send_sms", label: "Send SMS", kind: "sms", help: "Texts the contact. Same consent rules as email; STOP replies always win." },
    { action: "wait", label: "Wait", kind: "wait", help: "Pauses this contact before the next step." },
    { action: "wait_until", label: "Wait until a date", kind: "wait", help: "Pauses until a time in the trigger, e.g. 24 hours before a booking." },
    { action: "if_else", label: "If / else", kind: "branch", help: "Splits the flow: contacts who match go down Yes, everyone else down No." },
    { action: "exit_if", label: "Goal: stop if…", kind: "goal", help: "Takes the contact out of this automation as soon as the goal is met." },
    { action: "add_tag", label: "Add tag", kind: "data", help: "Adds a tag (this can start other automations)." },
    { action: "remove_tag", label: "Remove tag", kind: "data", help: "Removes a tag." },
    { action: "set_field", label: "Set field", kind: "data", help: "Saves a value on the contact." },
    { action: "add_score", label: "Add to lead score", kind: "data", help: "Adds (or takes away) lead-score points." },
    { action: "set_stage", label: "Move deal stage", kind: "data", help: "Creates or moves the contact's deal on the pipeline board." },
    { action: "notify_team", label: "Alert the team", kind: "team", help: "Emails your team about this contact (uses an internal template)." },
  ];
  const BY_ACTION = Object.fromEntries(BLOCKS.map((b) => [b.action, b]));
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  function plural(n, word) { return `${n} ${word}${n === 1 ? "" : "s"}`; }

  function initBuilder(root, data) {
    const cat = data.catalog;
    const canWrite = data.can_write;
    const auto = clone(data.automation);
    auto.steps = auto.steps || [];
    let saved = clone(auto);
    let selected = "trigger"; // "trigger" or a path array like [2, "then", 0]
    let dragPayload = null;
    let errors = [];
    let savedNote = "";

    const tplBy = Object.fromEntries(cat.templates.map((t) => [t.key, t]));
    const smsBy = Object.fromEntries((cat.sms_templates || []).map((t) => [t.key, t]));

    // ---------------------------------------------------------- tree helpers
    function listAt(listPath) { // listPath: [] or [..., i, "then"|"else"]
      let list = auto.steps;
      for (let i = 0; i < listPath.length; i += 2) list = list[listPath[i]][listPath[i + 1]];
      return list;
    }
    function stepAt(path) { return listAt(path.slice(0, -1))[path[path.length - 1]]; }
    function isInside(listPath, stepPath) { // is listPath inside the step at stepPath (or equal)?
      return stepPath.every((p, i) => listPath[i] === p) && listPath.length > stepPath.length;
    }

    function defaults(action) {
      const marketing = cat.templates.find((t) => t.kind !== "internal");
      const internal = cat.templates.find((t) => t.kind === "internal");
      const sms = (cat.sms_templates || [])[0];
      const pipe = Object.keys(cat.pipelines || {})[0];
      return {
        send_email: { action, template: marketing ? marketing.key : "" },
        send_sms: { action, template: sms ? sms.key : "" },
        notify_team: { action, template: internal ? internal.key : "" },
        wait: { action, days: 1 },
        wait_until: { action, field: "event.data.start", offset_hours: -24 },
        if_else: { action, condition: { has_tag: (cat.tags || [])[0] || "customer" }, then: [], else: [] },
        exit_if: { action, condition: { event_since_enrollment: "order.paid" } },
        add_tag: { action, tag: "" },
        remove_tag: { action, tag: "" },
        set_field: { action, field: "", value: "" },
        add_score: { action, points: 10 },
        set_stage: { action, pipeline: pipe || "", stage: pipe ? cat.pipelines[pipe][0] : "" },
      }[action];
    }

    function describe(s) {
      switch (s.action) {
        case "send_email": { const t = tplBy[s.template]; return t ? `“${t.subject}”` : "Pick a template"; }
        case "notify_team": { const t = tplBy[s.template]; return t ? `“${t.subject}” to the team` : "Pick an internal template"; }
        case "send_sms": { const t = smsBy[s.template]; return t ? `“${t.body.slice(0, 60)}${t.body.length > 60 ? "…" : ""}”` : "Pick an SMS template"; }
        case "wait": {
          const parts = [];
          if (s.days) parts.push(plural(s.days, "day"));
          if (s.hours) parts.push(plural(s.hours, "hour"));
          if (s.minutes) parts.push(plural(s.minutes, "minute"));
          return parts.join(" ") || "Set how long";
        }
        case "wait_until": {
          const h = Number(s.offset_hours || 0);
          return h ? `${Math.abs(h)} h ${h < 0 ? "before" : "after"} ${s.field}` : `At ${s.field}`;
        }
        case "if_else": return "If " + CRM.condText(s.condition);
        case "exit_if": return "Stop when " + CRM.condText(s.condition);
        case "add_tag": case "remove_tag": return s.tag ? `“${s.tag}”` : "Pick a tag";
        case "set_field": return s.field ? `${s.field} = ${s.value === "" ? "(empty)" : s.value}` : "Pick a field";
        case "add_score": return `${s.points >= 0 ? "+" : ""}${s.points} points`;
        case "set_stage": return s.stage ? `${s.pipeline}: ${s.stage}` : "Pick a stage";
        default: return s.action;
      }
    }

    function problem(s) {
      if (["send_email", "notify_team"].includes(s.action) && !tplBy[s.template]) return true;
      if (s.action === "send_sms" && !smsBy[s.template]) return true;
      if (["add_tag", "remove_tag"].includes(s.action) && !s.tag) return true;
      if (s.action === "set_field" && !s.field) return true;
      if (s.action === "wait" && !(s.days || s.hours || s.minutes)) return true;
      return false;
    }

    function triggerText() {
      const t = auto.trigger || {};
      if (t.segment) {
        const seg = cat.segments.find((s) => s.key === t.segment);
        return `Contact enters “${seg ? seg.name : t.segment}”`;
      }
      const ev = Array.isArray(t.event) ? t.event.join(" or ") : t.event || "(pick an event)";
      return ev + (t.where ? " · if " + CRM.condText(t.where) : "");
    }

    function reentryText() {
      const r = auto.reentry || "never";
      if (r === "never") return "Each contact goes through once.";
      if (r === "always") return "A contact can start again every time.";
      return `A contact can start again after ${plural(r.after_days, "day")}.`;
    }

    // ---------------------------------------------------------- mutations
    function insert(listPath, index, step) {
      listAt(listPath).splice(index, 0, step);
      selected = [...listPath, index];
      errors = []; savedNote = "";
      render();
    }
    function move(fromPath, listPath, index) {
      if (isInside(listPath, fromPath)) return; // can't drop a branch into itself
      const fromList = listAt(fromPath.slice(0, -1));
      const fromIndex = fromPath[fromPath.length - 1];
      const [step] = fromList.splice(fromIndex, 1);
      // Removing first shifts later positions in the same list (and lists nested after it).
      const target = listPath.slice();
      const parent = fromPath.slice(0, -1);
      if (target.length > parent.length && parent.every((p, i) => target[i] === p) && target[parent.length] > fromIndex) {
        target[parent.length] -= 1;
      }
      let idx = index;
      if (same(target, parent) && index > fromIndex) idx -= 1;
      listAt(target).splice(idx, 0, step);
      selected = [...target, idx];
      errors = []; savedNote = "";
      render();
    }
    function remove(path) {
      const s = stepAt(path);
      if (s.action === "if_else" && (s.then.length || s.else.length) && !confirm("Delete this if/else and every step inside it?")) return;
      listAt(path.slice(0, -1)).splice(path[path.length - 1], 1);
      selected = "trigger";
      render();
    }
    function duplicate(path) {
      const list = listAt(path.slice(0, -1));
      const i = path[path.length - 1];
      list.splice(i + 1, 0, clone(list[i]));
      selected = [...path.slice(0, -1), i + 1];
      render();
    }

    // ---------------------------------------------------------- menu (click a "+")
    let menu = null, menuTrigger = null;
    function closeMenu() { if (menu) { menu.remove(); menu = null; } }
    document.addEventListener("click", (e) => { if (menu && !menu.contains(e.target) && !e.target.classList.contains("drop")) closeMenu(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && menu) { e.preventDefault(); closeMenu(); menuTrigger?.focus(); } });
    function openMenu(btn, listPath, index) {
      closeMenu();
      menuTrigger = btn;
      menu = el("div", { class: "menu", role: "menu" }, BLOCKS.map((b) => el("button", { type: "button", role: "menuitem",
        onclick: () => { closeMenu(); insert(listPath, index, defaults(b.action)); } },
        el("span", { class: "dot k-" + b.kind }), b.label)));
      const r = btn.getBoundingClientRect();
      document.body.append(menu);
      const bounds = menu.getBoundingClientRect();
      menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - bounds.width - 8)) + window.scrollX}px`;
      menu.style.top = `${Math.max(8, Math.min(r.bottom + 4, window.innerHeight - bounds.height - 8)) + window.scrollY}px`;
      menu.querySelector("button").focus();
    }

    // ---------------------------------------------------------- rendering
    function dropZone(listPath, index) {
      if (!canWrite) return el("div", { class: "wire" });
      const z = el("button", { type: "button", class: "drop", "aria-label": "Add a step here", title: "Drop a block here, or click to pick one",
        onclick: (e) => { e.stopPropagation(); openMenu(z, listPath, index); } }, "+");
      z.addEventListener("dragover", (e) => { if (dragPayload) { e.preventDefault(); z.classList.add("over"); } });
      z.addEventListener("dragleave", () => z.classList.remove("over"));
      z.addEventListener("drop", (e) => {
        e.preventDefault(); z.classList.remove("over");
        const p = dragPayload; dragPayload = null;
        if (!p) return;
        if (p.action) insert(listPath, index, defaults(p.action));
        else if (p.path) move(p.path, listPath, index);
      });
      return z;
    }

    function stepNode(step, path) {
      const b = BY_ACTION[step.action] || { label: step.action, kind: "data" };
      const sel = Array.isArray(selected) && same(selected, path);
      const node = el("button", { type: "button", class: `node${sel ? " sel" : ""}${problem(step) ? " bad" : ""}`,
        draggable: canWrite ? "true" : null, "aria-pressed": sel ? "true" : "false",
        onclick: () => { selected = path; render(); } },
        el("span", { class: "dot k-" + b.kind }),
        el("span", {}, el("span", { class: "t", text: b.label }), el("span", { class: "d", text: describe(step) })));
      node.addEventListener("dragstart", (e) => { dragPayload = { path }; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", "step"); });
      node.addEventListener("dragend", () => { dragPayload = null; });
      return node;
    }

    function renderList(listPath) {
      const frag = el("div", { class: "flow" });
      const list = listAt(listPath);
      list.forEach((step, i) => {
        const path = [...listPath, i];
        frag.append(el("div", { class: "wire" }), dropZone(listPath, i), el("div", { class: "wire" }), stepNode(step, path));
        if (step.action === "if_else") {
          frag.append(el("div", { class: "wire" }), el("div", { class: "branches" },
            el("div", { class: "arm yes" }, el("span", { class: "label", text: "Yes" }), renderList([...path, "then"])),
            el("div", { class: "arm no" }, el("span", { class: "label", text: "No" }), renderList([...path, "else"]))));
        }
      });
      frag.append(el("div", { class: "wire" }), dropZone(listPath, list.length));
      return frag;
    }

    function field(label, input, help) {
      return el("label", {}, label, input, help ? el("span", { class: "hint", text: help }) : null);
    }
    function input(value, onInput, attrs) {
      const i = el("input", { value: value === undefined || value === null ? "" : value, disabled: !canWrite, ...(attrs || {}) });
      i.addEventListener("input", () => { onInput(i.value); refreshCanvas(); });
      return i;
    }
    function select(options, value, onChange, attrs) {
      const s = el("select", { disabled: !canWrite, ...(attrs || {}) }, options.map(([v, l]) => el("option", { value: v, text: l })));
      s.value = value === undefined || value === null ? "" : value;
      s.addEventListener("change", () => { onChange(s.value); render(); });
      return s;
    }
    function num(value, onInput, attrs) {
      return input(value, (v) => onInput(v === "" ? 0 : Number(v)), { type: "number", ...(attrs || {}) });
    }

    function inspectTrigger() {
      const t = auto.trigger || (auto.trigger = { event: "form.submitted" });
      const box = el("div", { class: "stack" }, el("h2", { text: "Trigger" }),
        el("p", { class: "help", text: "What starts this automation for a contact." }));
      const kind = t.segment !== undefined ? "segment" : "event";
      box.append(field("Start when", select([["event", "Something happens (an event)"], ["segment", "A contact enters a segment"]], kind,
        (v) => { auto.trigger = v === "segment" ? { segment: (cat.segments[0] || {}).key || "" } : { event: "form.submitted" }; })));
      if (kind === "segment") {
        box.append(field("Segment", select(cat.segments.map((s) => [s.key, s.name]), t.segment, (v) => { t.segment = v; }),
          "Checked every run: good for time-based rules like “no order in 90 days”."));
      } else {
        const evs = Array.isArray(t.event) ? t.event.join(", ") : t.event || "";
        box.append(field("Event", input(evs, (v) => {
          const parts = v.split(",").map((s) => s.trim()).filter(Boolean);
          t.event = parts.length > 1 ? parts : parts[0] || "";
        }, { list: CRM.datalist("dl-events", cat.events) }), "Separate several with commas."));
        const holder = el("div");
        box.append(el("div", { class: "field" }, el("span", { class: "label", text: "Only if (optional)" }), holder));
        CRM.ConditionEditor(holder, t.where, { catalog: cat, context: "event", disabled: !canWrite, allowEmpty: true,
          onChange: (c) => { if (c) t.where = c; else delete t.where; refreshCanvas(); } });
      }
      const r = auto.reentry || "never";
      const rkind = typeof r === "object" ? "after" : r;
      box.append(field("Can a contact go through again?", select([["never", "No, only once"], ["always", "Yes, every time it triggers"], ["after", "Yes, after some days"]], rkind,
        (v) => { auto.reentry = v === "after" ? { after_days: 30 } : v; })));
      if (rkind === "after") box.append(field("Days before they can start again", num(r.after_days, (v) => { auto.reentry = { after_days: v }; }, { min: 1 })));
      box.append(el("p", { class: "help", text: reentryText() }));
      return box;
    }

    function inspectStep(path) {
      const s = stepAt(path);
      const b = BY_ACTION[s.action] || { label: s.action };
      const box = el("div", { class: "stack" }, el("h2", { text: b.label }), el("p", { class: "help", text: b.help || (cat.actions || {})[s.action] || "" }));
      const emailOpts = (internal) => [["", "Choose…"], ...cat.templates.filter((t) => (t.kind === "internal") === internal)
        .map((t) => [t.key, `${t.subject} (${t.kind})`])];
      switch (s.action) {
        case "send_email":
          box.append(field("Template", select(emailOpts(false), s.template, (v) => { s.template = v; }),
            "Marketing emails only reach contacts with consent; transactional ones always go."));
          if (s.template) box.append(el("a", { href: `/templates/email/${s.template}`, target: "_blank", text: "Open this template ↗" }));
          break;
        case "notify_team":
          box.append(field("Internal template", select(emailOpts(true), s.template, (v) => { s.template = v; }),
            cat.team_email ? "Goes to the team alert email in Settings." : "Set a team alert email in Settings first."));
          break;
        case "send_sms":
          box.append(field("SMS template", select([["", "Choose…"], ...(cat.sms_templates || []).map((t) => [t.key, `${t.key} (${t.kind})`])], s.template, (v) => { s.template = v; }),
            "Needs a phone number. Marketing SMS needs consent; STOP replies are honoured."));
          if (s.template) box.append(el("a", { href: `/templates/sms/${s.template}`, target: "_blank", text: "Open this template ↗" }));
          break;
        case "wait":
          box.append(el("div", { class: "row" },
            field("Days", num(s.days || 0, (v) => { s.days = v; }, { min: 0 })),
            field("Hours", num(s.hours || 0, (v) => { s.hours = v; }, { min: 0 })),
            field("Minutes", num(s.minutes || 0, (v) => { s.minutes = v; }, { min: 0 }))));
          break;
        case "wait_until":
          box.append(field("Date in the trigger event", input(s.field, (v) => { s.field = v; }, { placeholder: "event.data.start" }),
            "e.g. event.data.start for a booking time."),
            field("Hours offset", num(s.offset_hours || 0, (v) => { s.offset_hours = v; }), "-24 = one day before; 2 = two hours after."));
          break;
        case "if_else": case "exit_if": {
          const holder = el("div");
          box.append(el("div", { class: "field" }, el("span", { class: "label", text: s.action === "if_else" ? "Go down “Yes” when" : "Stop the automation when" }), holder));
          CRM.ConditionEditor(holder, s.condition, { catalog: cat, context: "step", disabled: !canWrite,
            onChange: (c) => { s.condition = c; refreshCanvas(); } });
          if (s.action === "if_else") box.append(el("p", { class: "help", text: "Drop steps under Yes and No. Both paths carry on with the step after the split." }));
          break;
        }
        case "add_tag": case "remove_tag":
          box.append(field("Tag", input(s.tag, (v) => { s.tag = v.trim().toLowerCase(); }, { list: CRM.datalist("dl-tags", cat.tags) })));
          break;
        case "set_field":
          box.append(field("Field name", input(s.field, (v) => { s.field = v.trim(); }, { placeholder: "e.g. vip_since" })),
            field("Value", input(s.value, (v) => { s.value = CRM.typed(v); })));
          break;
        case "add_score":
          box.append(field("Points", num(s.points, (v) => { s.points = v; }), "Negative numbers take points away."));
          break;
        case "set_stage": {
          const pipes = Object.keys(cat.pipelines || {});
          box.append(field("Pipeline", select(pipes.map((p) => [p, p]), s.pipeline, (v) => { s.pipeline = v; s.stage = cat.pipelines[v][0]; })));
          if (s.pipeline && cat.pipelines[s.pipeline]) box.append(field("Stage", select(cat.pipelines[s.pipeline].map((x) => [x, x]), s.stage, (v) => { s.stage = v; })));
          break;
        }
      }
      if (canWrite) box.append(el("div", { class: "row" },
        el("button", { type: "button", class: "small", onclick: () => duplicate(path) }, "Duplicate"),
        el("button", { type: "button", class: "small danger", onclick: () => remove(path) }, "Delete step")));
      return box;
    }

    let canvasEl, inspectorEl, headEl;

    function refreshCanvas() {
      // Re-draw the flow only (keeps focus in the inspector while typing).
      const fresh = buildCanvas();
      canvasEl.replaceWith(fresh); canvasEl = fresh;
      updateHead();
    }

    function buildCanvas() {
      const trig = el("button", { type: "button", class: `node trigger${selected === "trigger" ? " sel" : ""}`,
        onclick: () => { selected = "trigger"; render(); } },
        el("span", { class: "dot k-send" }), el("span", {}, el("span", { class: "t", text: "Trigger" }), el("span", { class: "d", text: triggerText() })));
      return el("section", { class: "canvas", "aria-label": "Flow" }, el("div", { class: "flow" }, trig, renderList([]), el("div", { class: "wire" }), el("span", { class: "end", text: "End" })));
    }

    function updateHead() {
      const dirty = !same(auto, saved);
      const status = headEl.querySelector("[data-status]");
      if (status) status.textContent = savedNote || (dirty ? "Unsaved changes" : data.is_new ? "Not saved yet" : "All changes saved");
    }

    async function save() {
      errors = []; savedNote = "Saving…"; updateHead();
      const res = await CRM.post(`/automations/${data.is_new ? "" : auto.key}/save`, { automation: auto });
      if (res.ok) {
        saved = clone(auto);
        if (data.is_new) { window.location.href = res.body.url + "?ok=" + encodeURIComponent("Automation created."); return; }
        savedNote = "Saved"; render();
      } else {
        errors = res.body.errors || [res.body.error || "Couldn't save."]; savedNote = ""; render();
      }
    }

    function render() {
      closeMenu();
      root.replaceChildren();
      const nameInput = el("input", { class: "name", value: auto.name, "aria-label": "Automation name", disabled: !canWrite });
      nameInput.addEventListener("input", () => { auto.name = nameInput.value; updateHead(); });
      const active = el("label", { class: "check" }, el("input", { type: "checkbox", checked: auto.active ? true : null, disabled: !canWrite || data.execution_enabled === false,
        onchange: (e) => { auto.active = e.target.checked; updateHead(); } }), data.execution_enabled === false ? "Execution disabled" : "Switched on");
      headEl = el("div", { class: "bhead" }, nameInput, el("span", { class: "spacer" }), el("span", { class: "hint", "data-status": "" }),
        canWrite ? active : el("span", { class: "pill", text: auto.active ? "on" : "off" }),
        canWrite ? el("button", { type: "button", class: "primary", onclick: save }, data.is_new ? "Create automation" : "Save") : null);
      root.append(headEl);
      if (errors.length) root.append(el("div", { class: "errors", role: "alert", style: "grid-column: 1 / -1" },
        el("strong", { text: "Not saved. Fix these:" }), el("ul", {}, errors.map((e) => el("li", { text: e })))));
      const palette = canWrite ? el("aside", { class: "palette", "aria-label": "Blocks" }, el("h2", { text: "Blocks" }),
        BLOCKS.map((b) => {
          const item = el("div", { class: "pal-item", draggable: "true", title: "Drag onto a + in the flow" },
            el("span", { class: "dot k-" + b.kind }), b.label);
          item.addEventListener("dragstart", (e) => { dragPayload = { action: b.action }; e.dataTransfer.effectAllowed = "copy"; e.dataTransfer.setData("text/plain", b.action); });
          item.addEventListener("dragend", () => { dragPayload = null; });
          return item;
        }), el("p", { class: "hint", text: "Drag a block onto a +, or click a + to choose." })) : el("aside", { class: "palette" });
      canvasEl = buildCanvas();
      inspectorEl = el("aside", { class: "inspector card" }, selected === "trigger" ? inspectTrigger() : inspectStep(selected));
      root.append(palette, canvasEl, inspectorEl);
      if (!data.is_new && canWrite) {
        root.append(el("form", { method: "post", action: `/automations/${auto.key}/delete`, style: "grid-column: 1 / -1",
          onsubmit: (e) => { if (!confirm("Delete this automation? Contacts in it stop at their next step.")) e.preventDefault(); } },
          el("input", { type: "hidden", name: "csrf", value: CRM.csrf() }), el("button", { class: "danger" }, "Delete automation")));
      }
      updateHead();
    }

    CRM.hasUnsavedChanges=()=>!same(auto,saved);
    CRM.discardUnsavedChanges=()=>{saved=clone(auto);};
    window.addEventListener("beforeunload", (e) => { if (CRM.hasUnsavedChanges()) { e.preventDefault(); e.returnValue = ""; } });
    render();
  }

  document.addEventListener("DOMContentLoaded", () => {
    const b = document.getElementById("builder-data");
    if (b) initBuilder(document.getElementById("builder"), JSON.parse(b.textContent));
    const r = document.getElementById("rules-data");
    if (r) {
      const data = JSON.parse(r.textContent);
      const target = document.getElementById("rules");
      const form = document.getElementById("segment-form");
      const disabled = !form.querySelector("button.primary");
      CRM.ConditionEditor(document.getElementById("rules-editor"), data.rules, { catalog: data.catalog, context: "contact", disabled,
        onChange: (c) => { target.value = JSON.stringify(c); } });
    }
  });
})();
