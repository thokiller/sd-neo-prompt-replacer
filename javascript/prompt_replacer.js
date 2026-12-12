/**
 * Forge Prompt Replacer
 *
 * Keeps per-tab lists of "find -> replace" prompt rules. Enabling a rule rewrites the
 * prompt box immediately, disabling it puts the original text back. Rules are re-applied
 * automatically whenever a prompt arrives from outside (Send to img2img / inpaint, paste
 * of generation parameters, styles, ...).
 */
(function () {
    "use strict";

    const STORAGE_KEY = "forge_prompt_replacer_v1";
    const SCOPES = ["txt2img", "img2img", "inpaint"];
    const SCOPE_LABELS = { txt2img: "txt2img", img2img: "img2img", inpaint: "Inpaint" };

    const FIELD_MAP = {
        txt2img: { positive: "txt2img_prompt", negative: "txt2img_neg_prompt" },
        img2img: { positive: "img2img_prompt", negative: "img2img_neg_prompt" },
        inpaint: { positive: "img2img_prompt", negative: "img2img_neg_prompt" },
    };

    // Sub-tab buttons of #mode_img2img, in render order.
    const INPAINT_SUBTAB_INDEXES = [2, 3, 4]; // Inpaint, Inpaint sketch, Inpaint upload

    const USER_INPUT_GRACE_MS = 600;
    const EXTERNAL_APPLY_DELAY_MS = 150;

    let state = null;
    let carriedOverRules = 0;
    let activeImg2imgScope = "img2img";
    const watched = {}; // fieldId -> { lastSeen, lastUserInputAt, bound }
    const pendingApply = {}; // fieldId -> timeout id

    /* ------------------------------------------------------------------ state */

    function defaultScopeState() {
        return { enabled: true, rules: [] };
    }

    function defaultState() {
        const scopes = {};
        SCOPES.forEach((scope) => (scopes[scope] = defaultScopeState()));
        return { version: 1, scopes: scopes };
    }

    function normalizeRule(raw) {
        return {
            id: raw && raw.id ? String(raw.id) : newId(),
            name: raw && typeof raw.name === "string" ? raw.name : "",
            find: raw && typeof raw.find === "string" ? raw.find : "",
            replace: raw && typeof raw.replace === "string" ? raw.replace : "",
            target: raw && raw.target === "negative" ? "negative" : "positive",
            enabled: !!(raw && raw.enabled),
            caseSensitive: !!(raw && raw.caseSensitive),
            tagMode: !raw || raw.tagMode === undefined ? true : !!raw.tagMode,
            appliedCount: raw && Number.isFinite(raw.appliedCount) ? raw.appliedCount : 0,
        };
    }

    /**
     * Rules never survive a page load in enabled state: a reload discards the DOM but not the
     * saved rules, so a rule left ticked would silently rewrite the next prompt that arrives.
     */
    function loadState() {
        const fresh = defaultState();
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return fresh;
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== "object" || !parsed.scopes) return fresh;
            SCOPES.forEach((scope) => {
                const stored = parsed.scopes[scope];
                if (!stored) return;
                fresh.scopes[scope] = {
                    enabled: stored.enabled !== false,
                    rules: Array.isArray(stored.rules)
                        ? stored.rules.map((rule) => {
                              if (rule && rule.enabled) carriedOverRules += 1;
                              return normalizeRule(Object.assign({}, rule, { enabled: false, appliedCount: 0 }));
                          })
                        : [],
                };
            });
        } catch (err) {
            console.error("Prompt Replacer: could not read saved rules.", err);
        }
        return fresh;
    }

    function saveState() {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        } catch (err) {
            console.error("Prompt Replacer: could not save rules.", err);
        }
    }

    function newId() {
        return "pr-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
    }

    function scopeState(scope) {
        if (!state.scopes[scope]) state.scopes[scope] = defaultScopeState();
        return state.scopes[scope];
    }

    /* ---------------------------------------------------------------- options */

    function option(name, fallback) {
        if (typeof opts === "undefined" || opts === null || !(name in opts)) return fallback;
        return opts[name];
    }

    /* ------------------------------------------------------------- dom access */

    function app() {
        return typeof gradioApp === "function" ? gradioApp() : document;
    }

    function getTextarea(fieldId) {
        const host = app().getElementById(fieldId);
        return host ? host.querySelector("textarea") : null;
    }

    function getFieldValue(fieldId) {
        const textarea = getTextarea(fieldId);
        return textarea ? textarea.value : null;
    }

    function setFieldValue(fieldId, value) {
        const textarea = getTextarea(fieldId);
        if (!textarea || textarea.value === value) return false;
        textarea.value = value;
        if (typeof updateInput === "function") {
            updateInput(textarea);
        } else {
            textarea.dispatchEvent(new Event("input", { bubbles: true }));
        }
        markSeen(fieldId, value);
        return true;
    }

    function markSeen(fieldId, value) {
        if (!watched[fieldId]) watched[fieldId] = { lastSeen: value, lastUserInputAt: 0, bound: false };
        else watched[fieldId].lastSeen = value;
    }

    /* ------------------------------------------------------------ replacement */

    // Characters that end a prompt tag. Used as the boundary in tag mode.
    const TAG_DELIMS = ",\\n()\\[\\]{}|:<>";

    function escapeRegex(text) {
        return text.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&");
    }

    /**
     * Turns literal user text into a regex body where every run of whitespace matches any
     * run of whitespace, so "closed mouth" also matches "closed  mouth" and "closed\nmouth".
     * Commas inside the pattern tolerate spacing around them as well.
     */
    function buildPatternSource(text, tagMode) {
        let body = text.trim();
        if (tagMode) body = body.replace(/^[,\s]+/, "").replace(/[,\s]+$/, "");
        if (!body) return null;

        const parts = body.split(/(\s*,\s*|\s+)/).filter((part) => part.length > 0);
        const last = parts.length - 1;

        return parts
            .map((part, index) => {
                if (part.indexOf(",") !== -1) {
                    if (index === 0) return ",\\s*";
                    if (index === last) return "\\s*,";
                    return "\\s*,\\s*";
                }
                if (/^\s+$/.test(part)) return "\\s+";
                return escapeRegex(part);
            })
            .join("");
    }

    /**
     * Capture group 1 holds the left boundary (start of prompt or a delimiter plus spacing),
     * which is preserved so the surrounding prompt punctuation stays intact.
     */
    function buildRegex(pattern, tagMode, caseSensitive) {
        const source = buildPatternSource(pattern, tagMode);
        if (!source) return null;

        const flags = caseSensitive ? "g" : "gi";
        const full = tagMode
            ? "(^|[" + TAG_DELIMS + "]\\s*)(?:" + source + ")(?=\\s*[" + TAG_DELIMS + "]|$)"
            : "()(?:" + source + ")";

        try {
            return new RegExp(full, flags);
        } catch (err) {
            console.error("Prompt Replacer: could not build a matcher for", pattern, err);
            return null;
        }
    }

    /**
     * Tidies the text that gets written into the prompt: extra spaces collapse to one and
     * comma spacing is normalized, so a sloppily typed replacement still yields a clean tag.
     * Loose mode inserts the text exactly as typed.
     */
    function replacementText(text, tagMode) {
        if (!tagMode) return text;
        return text
            .trim()
            .replace(/^[,\s]+/, "")
            .replace(/[,\s]+$/, "")
            .replace(/\s*,\s*/g, ", ")
            .replace(/\s+/g, " ");
    }

    function replaceOccurrences(text, find, replace, options, limit) {
        const regex = buildRegex(find, options.tagMode, options.caseSensitive);
        if (!regex) return { text: text, count: 0 };

        const replacement = replacementText(replace, options.tagMode);
        const max = Number.isFinite(limit) ? limit : Infinity;

        let out = "";
        let cursor = 0;
        let count = 0;
        let match;

        while (count < max && (match = regex.exec(text)) !== null) {
            const prefix = match[1] || "";
            const start = match.index + prefix.length;
            let end = regex.lastIndex;

            out += text.slice(cursor, start);

            if (replacement === "") {
                // Removing a tag: also drop the separator it leaves behind.
                const trailing = /^\s*,\s*/.exec(text.slice(end));
                if (trailing) end += trailing[0].length;
                else out = out.replace(/[,\s]*$/, "");
            } else {
                out += replacement;
            }

            cursor = end;
            count += 1;
            if (regex.lastIndex === match.index) regex.lastIndex += 1;
        }

        return { text: out + text.slice(cursor), count: count };
    }

    function ruleOptions(rule) {
        return { tagMode: rule.tagMode, caseSensitive: rule.caseSensitive };
    }

    function countOccurrences(text, needle, options) {
        if (!needle || !text) return 0;
        return replaceOccurrences(text, needle, needle, options, Infinity).count;
    }

    function fieldIdFor(scope, target) {
        const fields = FIELD_MAP[scope];
        return fields ? fields[target] : null;
    }

    function applyRule(scope, rule) {
        const fieldId = fieldIdFor(scope, rule.target);
        const current = fieldId ? getFieldValue(fieldId) : null;
        if (current === null) return 0;

        const result = replaceOccurrences(current, rule.find, rule.replace, ruleOptions(rule), Infinity);
        rule.appliedCount = result.count;
        if (result.count > 0) setFieldValue(fieldId, result.text);
        return result.count;
    }

    function revertRule(scope, rule, force) {
        const fieldId = fieldIdFor(scope, rule.target);
        const current = fieldId ? getFieldValue(fieldId) : null;
        if (current === null) return 0;

        const limit = force ? Infinity : rule.appliedCount;
        if (!force && !(limit > 0)) {
            rule.appliedCount = 0;
            return 0;
        }

        const result = replaceOccurrences(current, rule.replace, rule.find, ruleOptions(rule), limit);
        rule.appliedCount = 0;
        if (result.count > 0) setFieldValue(fieldId, result.text);
        return result.count;
    }

    function applyScope(scope, fieldId) {
        const data = scopeState(scope);
        if (!data.enabled) return 0;

        let total = 0;
        data.rules.forEach((rule) => {
            if (!rule.enabled) return;
            if (fieldId && fieldIdFor(scope, rule.target) !== fieldId) return;
            total += applyRule(scope, rule);
        });

        if (total > 0) saveState();
        return total;
    }

    function revertScope(scope, force) {
        const data = scopeState(scope);
        let total = 0;

        // Reverse order so stacked rules unwind the way they were applied.
        data.rules
            .slice()
            .reverse()
            .forEach((rule) => {
                if (!force && !rule.enabled) return;
                total += revertRule(scope, rule, force);
            });

        if (total > 0) saveState();
        return total;
    }

    /* ----------------------------------------------------------- scope lookup */

    function detectImg2imgScope() {
        const nav = app().querySelector("#mode_img2img > .tab-nav");
        if (nav) {
            const buttons = Array.prototype.slice.call(nav.querySelectorAll("button"));
            const index = buttons.findIndex((button) => button.classList.contains("selected"));
            if (index >= 0) return INPAINT_SUBTAB_INDEXES.includes(index) ? "inpaint" : "img2img";
        }

        const inpaintTabs = ["img2img_inpaint_tab", "img2img_inpaint_sketch_tab", "img2img_inpaint_upload_tab"];
        for (let i = 0; i < inpaintTabs.length; i++) {
            const element = app().getElementById(inpaintTabs[i]);
            if (element && element.offsetParent !== null) return "inpaint";
        }

        return "img2img";
    }

    function scopeOfRoot(root) {
        return root.dataset.tab === "img2img" ? activeImg2imgScope : "txt2img";
    }

    function roots() {
        return Array.prototype.slice.call(app().querySelectorAll(".prompt-replacer-root"));
    }

    function rootForScope(scope) {
        return roots().find((root) => scopeOfRoot(root) === scope) || null;
    }

    /* ------------------------------------------------------------------ notice */

    function notify(root, message, isError) {
        const notice = root.querySelector(".pr-notice");
        if (!notice) return;
        notice.textContent = message || "";
        notice.classList.toggle("pr-notice-error", !!isError);
        notice.classList.toggle("pr-notice-visible", !!message);
        if (notice._timer) clearTimeout(notice._timer);
        if (message) {
            notice._timer = setTimeout(() => {
                notice.classList.remove("pr-notice-visible");
                notice.textContent = "";
            }, 4000);
        }
    }

    /* --------------------------------------------------------------- rendering */

    function element(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function toolButton(label, title, className) {
        const button = element("button", "pr-btn" + (className ? " " + className : ""), label);
        button.type = "button";
        button.title = title;
        return button;
    }

    function render(root) {
        const scope = scopeOfRoot(root);
        const data = scopeState(scope);

        root.innerHTML = "";
        root.dataset.scope = scope;

        /* header */
        const header = element("div", "pr-header");

        const masterLabel = element("label", "pr-master");
        const master = document.createElement("input");
        master.type = "checkbox";
        master.checked = data.enabled;
        master.title = "Turn the whole rule set on or off";
        master.addEventListener("change", () => {
            data.enabled = master.checked;
            if (data.enabled) applyScope(scope);
            else revertScope(scope, false);
            saveState();
            render(root);
            notify(root, data.enabled ? "Rule set enabled." : "Rule set disabled, prompt restored.");
        });
        masterLabel.appendChild(master);
        masterLabel.appendChild(element("span", "pr-master-text", "Rule set: " + SCOPE_LABELS[scope]));
        header.appendChild(masterLabel);

        const actions = element("div", "pr-header-actions");

        const addButton = toolButton("+ Add rule", "Add a new replacement rule", "pr-btn-primary");
        addButton.addEventListener("click", () => {
            data.rules.push(normalizeRule({ name: "", find: "", replace: "", target: "positive" }));
            saveState();
            render(root);
            const inputs = root.querySelectorAll(".pr-rule:last-child .pr-find");
            if (inputs.length) inputs[0].focus();
        });
        actions.appendChild(addButton);

        const applyButton = toolButton("Apply now", "Apply every enabled rule to the current prompt");
        applyButton.addEventListener("click", () => {
            const count = applyScope(scope);
            render(root);
            notify(root, count ? "Replaced " + count + " occurrence(s)." : "Nothing to replace.");
        });
        actions.appendChild(applyButton);

        const revertButton = toolButton("Revert all", "Undo every replacement made by this rule set");
        revertButton.addEventListener("click", () => {
            const count = revertScope(scope, true);
            render(root);
            notify(root, count ? "Reverted " + count + " occurrence(s)." : "Nothing to revert.");
        });
        actions.appendChild(revertButton);

        const copySelect = document.createElement("select");
        copySelect.className = "pr-select pr-copy-select";
        copySelect.title = "Copy this rule set into another tab";
        const placeholder = element("option", null, "Copy to\u2026");
        placeholder.value = "";
        copySelect.appendChild(placeholder);
        SCOPES.filter((other) => other !== scope).forEach((other) => {
            const opt = element("option", null, SCOPE_LABELS[other]);
            opt.value = other;
            copySelect.appendChild(opt);
        });
        copySelect.addEventListener("change", () => {
            const target = copySelect.value;
            copySelect.value = "";
            if (!target) return;
            const clones = data.rules.map((rule) =>
                normalizeRule(Object.assign({}, rule, { id: newId(), enabled: false, appliedCount: 0 }))
            );
            scopeState(target).rules = scopeState(target).rules.concat(clones);
            saveState();
            notify(root, "Copied " + clones.length + " rule(s) to " + SCOPE_LABELS[target] + " (added disabled).");
        });
        actions.appendChild(copySelect);

        const exportButton = toolButton("Export", "Download all rule sets as JSON");
        exportButton.addEventListener("click", () => exportRules(root));
        actions.appendChild(exportButton);

        const importButton = toolButton("Import", "Load rule sets from a JSON file");
        importButton.addEventListener("click", () => importRules(root));
        actions.appendChild(importButton);

        header.appendChild(actions);
        root.appendChild(header);

        /* rules */
        const list = element("div", "pr-rules");
        if (!data.rules.length) {
            list.appendChild(
                element(
                    "div",
                    "pr-empty",
                    'No rules yet. Click "+ Add rule" and fill in what to search for and what to put in its place.'
                )
            );
        } else {
            data.rules.forEach((rule, index) => list.appendChild(renderRule(root, scope, data, rule, index)));
        }
        root.appendChild(list);

        root.appendChild(element("div", "pr-notice"));

        const help = element("div", "pr-help");
        help.textContent =
            "Ticking a rule rewrites the prompt box right away; unticking puts the original text back. " +
            "Enabled rules are re-applied automatically when a prompt arrives from Send to / paste. " +
            "Spacing is flexible, and Tag mode only matches complete prompt tags. " +
            "Rules always start switched off after a UI reload or restart.";
        root.appendChild(help);

        refreshStatuses();
    }

    function renderRule(root, scope, data, rule, index) {
        const row = element("div", "pr-rule");
        row.dataset.ruleId = rule.id;

        const order = element("div", "pr-order");
        const up = toolButton("\u25B2", "Move rule up", "pr-btn-icon");
        up.disabled = index === 0;
        up.addEventListener("click", () => moveRule(root, data, index, -1));
        const down = toolButton("\u25BC", "Move rule down", "pr-btn-icon");
        down.disabled = index === data.rules.length - 1;
        down.addEventListener("click", () => moveRule(root, data, index, 1));
        order.appendChild(up);
        order.appendChild(down);
        row.appendChild(order);

        const toggleLabel = element("label", "pr-toggle");
        const toggle = document.createElement("input");
        toggle.type = "checkbox";
        toggle.checked = rule.enabled;
        toggle.title = "Apply this replacement";
        toggle.addEventListener("change", () => {
            if (toggle.checked) {
                rule.enabled = true;
                const count = data.enabled ? applyRule(scope, rule) : 0;
                notify(
                    root,
                    !data.enabled
                        ? "Rule enabled, but the rule set itself is off."
                        : count
                          ? "Replaced " + count + " occurrence(s)."
                          : 'Nothing matched "' + rule.find + '" yet.'
                );
            } else {
                const count = revertRule(scope, rule, false);
                rule.enabled = false;
                if (!replacementText(rule.replace, rule.tagMode)) {
                    notify(root, "Rule disabled, but a rule that deletes text cannot be put back automatically.", true);
                } else {
                    notify(root, count ? "Reverted " + count + " occurrence(s)." : "Rule disabled.");
                }
            }
            saveState();
            refreshStatuses();
        });
        toggleLabel.appendChild(toggle);
        row.appendChild(toggleLabel);

        const status = element("span", "pr-status");
        status.dataset.ruleId = rule.id;
        row.appendChild(status);

        const name = document.createElement("input");
        name.type = "text";
        name.className = "pr-input pr-name";
        name.placeholder = "Label (optional)";
        name.value = rule.name;
        name.title = "Only a label for yourself";
        name.addEventListener("change", () => {
            rule.name = name.value;
            saveState();
        });
        row.appendChild(name);

        const find = document.createElement("input");
        find.type = "text";
        find.className = "pr-input pr-find";
        find.placeholder = "closed mouth,";
        find.value = rule.find;
        find.title = "Text to search for in the prompt";
        bindPatternInput(root, scope, data, rule, find, "find");
        row.appendChild(find);

        row.appendChild(element("span", "pr-arrow", "\u2192"));

        const replace = document.createElement("input");
        replace.type = "text";
        replace.className = "pr-input pr-replace";
        replace.placeholder = "open mouth,";
        replace.value = rule.replace;
        replace.title = "Text that takes its place";
        bindPatternInput(root, scope, data, rule, replace, "replace");
        row.appendChild(replace);

        const target = document.createElement("select");
        target.className = "pr-select pr-target";
        target.title = "Which prompt box this rule works on";
        [
            ["positive", "Positive"],
            ["negative", "Negative"],
        ].forEach((pair) => {
            const opt = element("option", null, pair[1]);
            opt.value = pair[0];
            if (rule.target === pair[0]) opt.selected = true;
            target.appendChild(opt);
        });
        target.addEventListener("change", () => {
            withRuleReapply(scope, data, rule, () => {
                rule.target = target.value === "negative" ? "negative" : "positive";
            });
            saveState();
            refreshStatuses();
        });
        row.appendChild(target);

        const tagButton = toolButton("Tag", "Match whole prompt tags only", "pr-btn-icon pr-tag");
        tagButton.classList.toggle("pr-active", rule.tagMode);
        tagButton.title = rule.tagMode
            ? "Tag mode: only matches a complete prompt tag, bounded by commas or the prompt start/end. Click for loose matching."
            : "Loose mode: matches anywhere, also inside a longer tag. Click for whole-tag matching.";
        tagButton.addEventListener("click", () => {
            withRuleReapply(scope, data, rule, () => {
                rule.tagMode = !rule.tagMode;
            });
            saveState();
            render(root);
        });
        row.appendChild(tagButton);

        const caseButton = toolButton("Aa", "Case sensitive matching", "pr-btn-icon pr-case");
        caseButton.classList.toggle("pr-active", rule.caseSensitive);
        caseButton.addEventListener("click", () => {
            withRuleReapply(scope, data, rule, () => {
                rule.caseSensitive = !rule.caseSensitive;
            });
            caseButton.classList.toggle("pr-active", rule.caseSensitive);
            saveState();
            refreshStatuses();
        });
        row.appendChild(caseButton);

        const swap = toolButton("\u21C4", "Swap search and replacement text", "pr-btn-icon");
        swap.addEventListener("click", () => {
            withRuleReapply(scope, data, rule, () => {
                const old = rule.find;
                rule.find = rule.replace;
                rule.replace = old;
            });
            saveState();
            render(root);
        });
        row.appendChild(swap);

        const revert = toolButton("\u21A9", "Force this replacement back, even if it was not applied here", "pr-btn-icon");
        revert.addEventListener("click", () => {
            if (!replacementText(rule.replace, rule.tagMode)) {
                notify(root, "This rule has no replacement text, so there is nothing to search back for.", true);
                return;
            }
            const count = revertRule(scope, rule, true);
            saveState();
            refreshStatuses();
            notify(root, count ? "Reverted " + count + " occurrence(s)." : "Nothing to revert.");
        });
        row.appendChild(revert);

        const duplicate = toolButton("\u29C9", "Duplicate this rule", "pr-btn-icon");
        duplicate.addEventListener("click", () => {
            const clone = normalizeRule(Object.assign({}, rule, { id: newId(), enabled: false, appliedCount: 0 }));
            data.rules.splice(index + 1, 0, clone);
            saveState();
            render(root);
        });
        row.appendChild(duplicate);

        const remove = toolButton("\u2715", "Delete this rule (click twice to confirm)", "pr-btn-icon pr-danger");
        remove.addEventListener("click", () => {
            if (remove.dataset.confirm !== "1") {
                remove.dataset.confirm = "1";
                remove.textContent = "Sure?";
                setTimeout(() => {
                    remove.dataset.confirm = "";
                    remove.textContent = "\u2715";
                }, 3000);
                return;
            }
            if (rule.enabled) revertRule(scope, rule, false);
            data.rules.splice(index, 1);
            saveState();
            render(root);
        });
        row.appendChild(remove);

        return row;
    }

    function bindPatternInput(root, scope, data, rule, input, key) {
        input.addEventListener("change", () => {
            const value = input.value;
            if (rule[key] === value) return;
            withRuleReapply(scope, data, rule, () => {
                rule[key] = value;
            });
            saveState();
            refreshStatuses();
        });
    }

    /**
     * Applies a change to an active rule without leaving stale text behind:
     * revert with the old pattern first, then re-apply with the new one.
     */
    function withRuleReapply(scope, data, rule, mutate) {
        const wasLive = rule.enabled && data.enabled;
        if (wasLive) revertRule(scope, rule, false);
        mutate();
        if (wasLive) applyRule(scope, rule);
    }

    function moveRule(root, data, index, delta) {
        const target = index + delta;
        if (target < 0 || target >= data.rules.length) return;
        const moved = data.rules.splice(index, 1)[0];
        data.rules.splice(target, 0, moved);
        saveState();
        render(root);
    }

    /* ---------------------------------------------------------------- statuses */

    function refreshStatuses() {
        roots().forEach((root) => {
            const scope = root.dataset.scope;
            if (!scope) return;
            const data = scopeState(scope);

            root.querySelectorAll(".pr-status").forEach((node) => {
                const rule = data.rules.find((item) => item.id === node.dataset.ruleId);
                if (!rule) return;

                const fieldId = fieldIdFor(scope, rule.target);
                const text = fieldId ? getFieldValue(fieldId) : null;
                const pending =
                    text !== null && rule.find ? countOccurrences(text, rule.find, ruleOptions(rule)) : 0;

                let cls = "pr-status pr-status-off";
                let title = "Rule is off";

                if (rule.enabled && data.enabled) {
                    if (pending > 0) {
                        cls = "pr-status pr-status-pending";
                        title = pending + ' unreplaced match(es) of "' + rule.find + '" in the prompt';
                    } else if (rule.appliedCount > 0) {
                        cls = "pr-status pr-status-on";
                        title = "Applied to " + rule.appliedCount + " occurrence(s)";
                    } else {
                        cls = "pr-status pr-status-idle";
                        title = "Enabled, nothing matched";
                    }
                } else if (rule.enabled) {
                    cls = "pr-status pr-status-idle";
                    title = "Rule set is off";
                }

                node.className = cls;
                node.title = title;
            });
        });
    }

    /* ------------------------------------------------------- import / export */

    function exportRules(root) {
        try {
            const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const link = document.createElement("a");
            link.href = url;
            link.download = "prompt-replacer-rules.json";
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            notify(root, "Rules exported.");
        } catch (err) {
            console.error("Prompt Replacer: export failed.", err);
            notify(root, "Export failed, see the browser console.", true);
        }
    }

    function importRules(root) {
        const picker = document.createElement("input");
        picker.type = "file";
        picker.accept = "application/json,.json";
        picker.addEventListener("change", () => {
            const file = picker.files && picker.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => {
                try {
                    const parsed = JSON.parse(String(reader.result));
                    const incoming = parsed && parsed.scopes ? parsed.scopes : null;
                    if (!incoming) throw new Error("unexpected file format");

                    let imported = 0;
                    SCOPES.forEach((scope) => {
                        const rules = incoming[scope] && Array.isArray(incoming[scope].rules) ? incoming[scope].rules : [];
                        const clones = rules.map((rule) =>
                            normalizeRule(Object.assign({}, rule, { id: newId(), enabled: false, appliedCount: 0 }))
                        );
                        scopeState(scope).rules = scopeState(scope).rules.concat(clones);
                        imported += clones.length;
                    });

                    saveState();
                    roots().forEach(render);
                    notify(root, "Imported " + imported + " rule(s), all added disabled.");
                } catch (err) {
                    console.error("Prompt Replacer: import failed.", err);
                    notify(root, "Import failed: not a valid Prompt Replacer file.", true);
                }
            };
            reader.readAsText(file);
        });
        picker.click();
    }

    /* ------------------------------------------------------------- prompt watch */

    function watchedFieldIds() {
        const ids = [];
        SCOPES.forEach((scope) => {
            ["positive", "negative"].forEach((target) => {
                const id = fieldIdFor(scope, target);
                if (id && !ids.includes(id)) ids.push(id);
            });
        });
        return ids;
    }

    function scopeOwningField(fieldId) {
        if (fieldId.startsWith("txt2img")) return "txt2img";
        return activeImg2imgScope;
    }

    function bindUserInput(fieldId) {
        const textarea = getTextarea(fieldId);
        if (!textarea) return;
        if (!watched[fieldId]) watched[fieldId] = { lastSeen: textarea.value, lastUserInputAt: 0, bound: false };
        if (watched[fieldId].bound) return;

        textarea.addEventListener("input", (event) => {
            if (event && event.isTrusted === false) return;
            watched[fieldId].lastUserInputAt = Date.now();
        });
        watched[fieldId].bound = true;
    }

    function scheduleExternalApply(fieldId) {
        if (pendingApply[fieldId]) clearTimeout(pendingApply[fieldId]);
        pendingApply[fieldId] = setTimeout(() => {
            pendingApply[fieldId] = null;
            const scope = scopeOwningField(fieldId);
            const count = applyScope(scope, fieldId);
            if (count > 0) {
                const root = rootForScope(scope);
                if (root) notify(root, "Prompt Replacer applied " + count + " replacement(s) to the incoming prompt.");
            }
            refreshStatuses();
        }, EXTERNAL_APPLY_DELAY_MS);
    }

    function pollPrompts() {
        watchedFieldIds().forEach((fieldId) => {
            const textarea = getTextarea(fieldId);
            if (!textarea) return;

            bindUserInput(fieldId);
            const entry = watched[fieldId];
            if (entry.lastSeen === textarea.value) return;

            const typedRecently = Date.now() - entry.lastUserInputAt < USER_INPUT_GRACE_MS;
            entry.lastSeen = textarea.value;

            if (typedRecently) {
                if (option("prompt_replacer_apply_while_typing", false)) scheduleExternalApply(fieldId);
                return;
            }
            if (option("prompt_replacer_auto_apply", true)) scheduleExternalApply(fieldId);
        });
    }

    function pollScope() {
        const detected = detectImg2imgScope();
        if (detected === activeImg2imgScope) return;

        const previous = activeImg2imgScope;
        activeImg2imgScope = detected;

        if (option("prompt_replacer_switch_scopes", true)) {
            revertScope(previous, false);
            applyScope(detected);
        }

        const root = roots().find((node) => node.dataset.tab === "img2img");
        if (root) {
            render(root);
            notify(root, "Switched to the " + SCOPE_LABELS[detected] + " rule set.");
        }
    }

    /* -------------------------------------------------------------------- init */

    function init() {
        state = loadState();
        activeImg2imgScope = detectImg2imgScope();

        const found = roots();
        if (!found.length) {
            console.warn("Prompt Replacer: panel root was not found.");
            return;
        }

        if (carriedOverRules > 0) saveState();
        found.forEach(render);

        if (carriedOverRules > 0) {
            found.forEach((root) =>
                notify(
                    root,
                    carriedOverRules +
                        " rule(s) were switched off by the reload. Tick the ones you need for this session."
                )
            );
        }

        watchedFieldIds().forEach((fieldId) => {
            const value = getFieldValue(fieldId);
            if (value !== null) markSeen(fieldId, value);
            bindUserInput(fieldId);
        });

        const interval = Math.max(100, parseInt(option("prompt_replacer_poll_interval", 250), 10) || 250);
        setInterval(() => {
            try {
                pollScope();
                pollPrompts();
                refreshStatuses();
            } catch (err) {
                console.error("Prompt Replacer: watch loop error.", err);
            }
        }, interval);
    }

    const ready = typeof onUiLoaded === "function" ? onUiLoaded : window.onUiLoaded;
    if (typeof ready === "function") ready(init);
    else console.warn("Prompt Replacer: onUiLoaded hook was not found.");
})();
