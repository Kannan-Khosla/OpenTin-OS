/* Pathworks CRM admin: shared helpers, pipeline board, template preview, CSV import, condition editor. */
(function () {
  "use strict";
  const CRM = (window.CRM = window.CRM || {});

  CRM.csrf = () => (document.querySelector("meta[name=csrf]") || {}).content || "";
  CRM.url = (url) => {
    const base=document.body.dataset.crmBase;
    return base&&url.startsWith('/')&&!url.startsWith(base+'/')?base+url:url;
  };
  CRM.post = async (url, data) => {
    url=CRM.url(url);
    let res;
    try {
      res = await fetch(url, {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": CRM.csrf() },
        body: JSON.stringify(data),
      });
    } catch (e) {
      return { ok: false, status: 0, body: { errors: ["Couldn't reach the CRM server. Check it's running, then try again."] } };
    }
    let body = {};
    try { body = await res.json(); } catch (e) { body = { errors: ["The server sent an unexpected reply (" + res.status + ")."] }; }
    return { ok: res.ok, status: res.status, body };
  };
  CRM.el = (tag, attrs, ...kids) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? "" : ['action','href','src'].includes(k) ? CRM.url(String(v)) : v);
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false)
      node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    return node;
  };
  CRM.datalist = (id, values) => {
    let list = document.getElementById(id);
    if (!list) { list = CRM.el("datalist", { id }); document.body.append(list); }
    list.replaceChildren(...(values || []).map((v) => CRM.el("option", { value: v })));
    return id;
  };
  CRM.typed = (raw) => {
    const t = String(raw).trim();
    if (/^-?\d+$/.test(t)) return parseInt(t, 10);
    if (/^-?\d+\.\d+$/.test(t)) return parseFloat(t);
    if (t === "true" || t === "false") return t === "true";
    return raw;
  };

  /* ---------------------------------------------------------------- condition editor
     context: "event"  -> rules about the trigger event (data.form, data.total ...)
              "contact"-> rules about a contact (tags, fields)
              "step"   -> contact rules + "did <event> since they started" */
  const OPS = [["equals", "is"], ["not_equals", "is not"], ["contains", "contains"], ["gt", ">"], ["gte", "≥"],
               ["lt", "<"], ["lte", "≤"], ["in", "is one of"], ["exists", "has a value"],
               ["older_than_days", "more than N days ago"], ["within_days", "within the last N days"]];
  const OP_LABEL = Object.fromEntries(OPS);

  CRM.condText = function condText(c) {
    if (!c || typeof c !== "object") return "always";
    const evs = (list) => list.every((x) => x && Object.keys(x).length === 1 && x.event_since_enrollment !== undefined);
    if (c.any && evs(c.any)) {
      const names = c.any.map((x) => x.event_since_enrollment);
      return `${names.slice(0, -1).join(", ")}${names.length > 1 ? " or " : ""}${names[names.length - 1]} happened since they started`;
    }
    if (c.all) return c.all.map(condText).join(" and ");
    if (c.any) return c.any.map(condText).join(" or ");
    if (c.not && c.not.has_tag !== undefined) return `doesn't have tag “${c.not.has_tag}”`;
    if (c.not) return "not (" + condText(c.not) + ")";
    if (c.has_tag !== undefined) return `has tag “${c.has_tag}”`;
    if (c.event_since_enrollment !== undefined) return `${c.event_since_enrollment} happened since they started`;
    if (c.field) {
      const op = OPS.map((o) => o[0]).find((o) => o in c);
      if (op === "exists") return `${c.field} ${c.exists ? "has a value" : "is empty"}`;
      if (op === "older_than_days") return `${c.field} more than ${c[op]} days ago`;
      if (op === "within_days") return `${c.field} within the last ${c[op]} days`;
      const val = Array.isArray(c[op]) ? c[op].join(", ") : c[op];
      return `${c.field} ${OP_LABEL[op] || op} ${val}`;
    }
    return JSON.stringify(c);
  };

  function simpleRow(c) {
    if (!c || typeof c !== "object") return null;
    if (c.has_tag !== undefined && Object.keys(c).length === 1) return { type: "tag", value: c.has_tag };
    if (c.not && Object.keys(c).length === 1 && c.not.has_tag !== undefined && Object.keys(c.not).length === 1)
      return { type: "no_tag", value: c.not.has_tag };
    if (c.event_since_enrollment !== undefined && Object.keys(c).length === 1) return { type: "event", value: c.event_since_enrollment };
    if (c.field) {
      const ops = Object.keys(c).filter((k) => k !== "field");
      if (ops.length === 1 && OP_LABEL[ops[0]]) {
        const v = c[ops[0]];
        return { type: "field", field: c.field, op: ops[0], value: Array.isArray(v) ? v.join(", ") : String(v) };
      }
    }
    return null;
  }

  function rowCond(r) {
    if (r.type === "tag") return { has_tag: r.value.trim() };
    if (r.type === "no_tag") return { not: { has_tag: r.value.trim() } };
    if (r.type === "event") return { event_since_enrollment: r.value.trim() };
    let v;
    if (r.op === "exists") v = r.value !== "false";
    else if (r.op === "in") v = r.value.split(",").map((s) => CRM.typed(s.trim())).filter((s) => s !== "");
    else if (["gt", "gte", "lt", "lte", "older_than_days", "within_days"].includes(r.op)) {
      const n = Number(r.value); v = Number.isFinite(n) && r.value.trim() !== "" ? n : r.value;
    } else v = CRM.typed(r.value);
    return { field: r.field.trim(), [r.op]: v };
  }

  CRM.ConditionEditor = function (root, cond, opts) {
    const { catalog = {}, context = "contact", onChange = () => {}, disabled = false, allowEmpty = false } = opts || {};
    const types = context === "event" ? [["field", "Event value"]]
      : [["tag", "Has tag"], ["no_tag", "Doesn't have tag"], ...(context === "step" ? [["event", "Did event since start"]] : []),
         ["field", "Field"]];
    const fieldList = CRM.datalist("dl-fields-" + context, context === "event"
      ? ["data.form", "data.total", "data.status", "data.items_summary", "source"] : catalog.fields || []);
    const tagList = CRM.datalist("dl-tags", catalog.tags || []);
    const eventList = CRM.datalist("dl-events", catalog.events || []);
    let state;

    function load(c) {
      if (!c || (typeof c === "object" && Object.keys(c).length === 0)) { state = { mode: "rows", join: "all", rows: [] }; return; }
      const one = simpleRow(c);
      if (one) { state = { mode: "rows", join: "all", rows: [one] }; return; }
      for (const join of ["all", "any"]) {
        if (Array.isArray(c[join]) && Object.keys(c).length === 1) {
          const rows = c[join].map(simpleRow);
          if (rows.every(Boolean)) { state = { mode: "rows", join, rows }; return; }
        }
      }
      state = { mode: "json", text: JSON.stringify(c, null, 2) };
    }

    function value() {
      if (state.mode === "json") {
        try { return JSON.parse(state.text || "null"); } catch (e) { return { __invalid: state.text }; }
      }
      const conds = state.rows.filter((r) => (r.type === "field" ? r.field.trim() : r.value.trim())).map(rowCond);
      if (!conds.length) return null;
      return conds.length === 1 ? conds[0] : { [state.join]: conds };
    }

    function changed() { onChange(value()); }

    function render() {
      root.replaceChildren();
      const box = CRM.el("div", { class: "cond" });
      if (state.mode === "json") {
        const ta = CRM.el("textarea", { class: "code", rows: 6, "aria-label": "Rule as JSON", disabled });
        ta.value = state.text;
        ta.addEventListener("input", () => { state.text = ta.value; changed(); });
        box.append(CRM.el("p", { class: "help", text: "This rule is too complex for the simple editor, so it's shown as JSON." }), ta);
        root.append(box);
        return;
      }
      if (state.rows.length > 1) {
        const sel = CRM.el("select", { "aria-label": "Match", disabled },
          CRM.el("option", { value: "all", text: "all of these" }), CRM.el("option", { value: "any", text: "any of these" }));
        sel.value = state.join;
        sel.addEventListener("change", () => { state.join = sel.value; changed(); });
        box.append(CRM.el("div", { class: "joiner" }, "Match", sel));
      }
      state.rows.forEach((r, i) => {
        const typeSel = CRM.el("select", { "aria-label": "Rule type", disabled },
          types.map(([v, l]) => CRM.el("option", { value: v, text: l })));
        typeSel.value = r.type;
        typeSel.addEventListener("change", () => {
          state.rows[i] = typeSel.value === "field" ? { type: "field", field: "", op: "equals", value: "" } : { type: typeSel.value, value: "" };
          render(); changed();
        });
        const del = CRM.el("button", { type: "button", class: "small", "aria-label": "Remove rule", disabled,
          onclick: () => { state.rows.splice(i, 1); render(); changed(); } }, "✕");
        const row = CRM.el("div", { class: "cond-row" }, CRM.el("div", { class: "line" }, typeSel, del));
        if (r.type === "field") {
          const f = CRM.el("input", { list: fieldList, value: r.field, placeholder: context === "event" ? "data.form" : "fields.total_spent", "aria-label": "Field", disabled });
          f.addEventListener("input", () => { r.field = f.value; changed(); });
          const op = CRM.el("select", { "aria-label": "Operator", disabled }, OPS.map(([v, l]) => CRM.el("option", { value: v, text: l })));
          op.value = r.op;
          let val;
          if (r.op === "exists") {
            val = CRM.el("select", { "aria-label": "Value", disabled }, CRM.el("option", { value: "true", text: "yes" }), CRM.el("option", { value: "false", text: "no" }));
            val.value = r.value === "false" ? "false" : "true";
            val.addEventListener("change", () => { r.value = val.value; changed(); });
          } else {
            val = CRM.el("input", { value: r.value, placeholder: r.op === "in" ? "a, b, c" : "value", "aria-label": "Value", disabled });
            val.addEventListener("input", () => { r.value = val.value; changed(); });
          }
          op.addEventListener("change", () => { r.op = op.value; if (r.op === "exists") r.value = "true"; render(); changed(); });
          row.append(f, CRM.el("div", { class: "line" }, op, val));
        } else {
          const list = r.type === "event" ? eventList : tagList;
          const v = CRM.el("input", { list, value: r.value, placeholder: r.type === "event" ? "order.paid" : "customer", "aria-label": "Value", disabled });
          v.addEventListener("input", () => { r.value = v.value; changed(); });
          row.append(v);
        }
        box.append(row);
      });
      if (!state.rows.length) box.append(CRM.el("p", { class: "help", text: allowEmpty ? "No conditions: always matches." : "Add a rule." }));
      if (!disabled) {
        box.append(CRM.el("div", { class: "row" },
          CRM.el("button", { type: "button", class: "small", onclick: () => {
            state.rows.push(types[0][0] === "field" ? { type: "field", field: "", op: "equals", value: "" } : { type: types[0][0], value: "" });
            render();
          } }, "+ Add rule"),
          CRM.el("button", { type: "button", class: "small", onclick: () => {
            state = { mode: "json", text: JSON.stringify(value(), null, 2) }; render();
          } }, "Edit as JSON")));
      }
      root.append(box);
    }

    load(cond);
    render();
    return { value };
  };

  /* ---------------------------------------------------------------- page wiring */
  document.addEventListener("DOMContentLoaded", () => {
    // Confirm before destructive form posts.
    document.querySelectorAll("form[data-confirm]").forEach((f) =>
      f.addEventListener("submit", (e) => { if (!confirm(f.dataset.confirm)) e.preventDefault(); }));

    // CSV import: read a chosen file into the textarea.
    document.querySelectorAll("input[type=file][data-fills]").forEach((input) =>
      input.addEventListener("change", () => {
        const file = input.files[0];
        if (!file) return;
        file.text().then((t) => { document.getElementById(input.dataset.fills).value = t; });
      }));

    // Pipeline board drag-and-drop.
    const board = document.querySelector(".board[data-can-write='1']");
    if (board) {
      let dragged = null;
      board.addEventListener("dragstart", (e) => {
        const card = e.target.closest(".deal");
        if (!card) return;
        dragged = card; card.classList.add("dragging");
        e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", card.dataset.deal);
      });
      board.addEventListener("dragend", () => { if (dragged) dragged.classList.remove("dragging"); board.querySelectorAll(".col").forEach((c) => c.classList.remove("drop")); });
      board.querySelectorAll(".col").forEach((col) => {
        col.addEventListener("dragover", (e) => { if (dragged) { e.preventDefault(); col.classList.add("drop"); } });
        col.addEventListener("dragleave", () => col.classList.remove("drop"));
        col.addEventListener("drop", async (e) => {
          e.preventDefault(); col.classList.remove("drop");
          if (!dragged || dragged.closest(".col") === col) return;
          const card = dragged;
          const from = card.closest(".col");
          col.querySelector(".cards").prepend(card);
          const res = await CRM.post("/pipeline/move", { deal_id: card.dataset.deal, stage: col.dataset.stage });
          if (!res.ok) { from.querySelector(".cards").prepend(card); alert(res.body.error || "Couldn't move the deal."); }
          board.querySelectorAll(".col").forEach((c) => { c.querySelector(".count").textContent = c.querySelectorAll(".deal").length; });
        });
      });
    }

    // Template editor: live preview.
    const tform = document.getElementById("template-form");
    if (tform) {
      const channel = tform.dataset.channel;
      let timer = null;
      const refresh = async () => {
        const fd = new FormData(tform);
        const res = await CRM.post("/templates/preview", { channel, kind: fd.get("kind"), subject: fd.get("subject"), html: fd.get("html"), body: fd.get("body") });
        if (!res.ok) return;
        if (channel === "email") {
          document.getElementById("pv-subject").textContent = res.body.subject || "(no subject)";
          document.getElementById("pv-frame").srcdoc = res.body.html || "";
        } else {
          document.getElementById("pv-sms").textContent = res.body.text || "";
          document.getElementById("sms-count").textContent = `${res.body.chars} characters with the opt-out line · ${res.body.segments} SMS segment${res.body.segments > 1 ? "s" : ""}`;
        }
      };
      tform.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(refresh, 300); });
      refresh();
    }
  });
})();
