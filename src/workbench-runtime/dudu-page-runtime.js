/* dudu Workbench Isolated Page Runtime (`dudu-page-runtime.js`).
 *
 * Runs strictly inside an isolated WKContentWorld (`dudu.workbench.runtime`)
 * on macOS WKWebView (or isolated test sandbox). NEVER pollutes the page's
 * global `window` object and NEVER writes ref attributes into the page DOM.
 *
 * Exposed on `globalThis.__duduPageRuntime` inside the isolated world only.
 */
(function () {
  var CHANNEL = '__DUDU_CONSOLE_CHANNEL__';
  var MAX_CONSOLE_ENTRIES = 500;
  var MAX_TREE_CHARS = 48000;
  var MAX_ELEMENTS = 400;
  var MAX_WAIT_MS = 60000;
  var REDACTED = '[REDACTED]';

  // --- Redaction (mirrors src-tauri/src/workbench/redact.rs) ---
  var RE_BEARER = /(\bbearer\s+)([A-Za-z0-9\-_.+\/=~]{6,})/gi;
  var RE_HEADER = /^(\s*(?:authorization|cookie|set-cookie|x-api-key)\s*:\s*)(.+)$/gim;
  var RE_PREFIX_TOKEN =
    /\b(?:sk-ant-|sk-proj-|sk-|ghp_|gho_|ghu_|ghs_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9\-_]{12,}/g;
  var RE_JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
  var RE_QUERY_SECRET =
    /([?&](?:access_token|refresh_token|id_token|api_key|apikey|token|secret|password|passwd|pwd|sig|signature|code|key|auth)=)([^&#\s"')\r\n]+)/gi;

  function redactText(raw) {
    if (typeof raw !== 'string' || !raw) return '';
    return raw
      .replace(RE_BEARER, '$1' + REDACTED)
      .replace(RE_HEADER, '$1' + REDACTED)
      .replace(RE_PREFIX_TOKEN, REDACTED)
      .replace(RE_JWT, REDACTED)
      .replace(RE_QUERY_SECRET, '$1' + REDACTED);
  }

  // --- Dangerous action & sensitive field checks (D3) ---
  var CN_DANGER = ['删除', '支付', '购买', '转账', '注销', '清空'];
  var EN_DANGER_WORDS = {
    delete: true,
    remove: true,
    pay: true,
    purchase: true,
    transfer: true,
    logout: true,
  };

  function isDangerousClickLabel(label) {
    var trimmed = String(label || '').trim();
    if (!trimmed) return false;
    for (var i = 0; i < CN_DANGER.length; i += 1) {
      if (trimmed.indexOf(CN_DANGER[i]) !== -1) return true;
    }
    var lower = trimmed.toLowerCase();
    if (lower.indexOf('log out') !== -1 || lower.indexOf('sign out') !== -1) {
      return true;
    }
    var words = lower.split(/[^a-z0-9]+/);
    for (var j = 0; j < words.length; j += 1) {
      if (EN_DANGER_WORDS[words[j]]) return true;
    }
    return false;
  }

  function isSensitiveField(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      if (el.hasAttribute('data-dudu-secret') || (el.closest && el.closest('[data-dudu-secret]'))) {
        return true;
      }
      var tag = (el.tagName || '').toLowerCase();
      if (tag === 'input') {
        var inputType = String(el.getAttribute('type') || el.type || '').toLowerCase().trim();
        if (inputType === 'password') return true;
      }
      var ac = String(el.getAttribute('autocomplete') || '').toLowerCase().trim();
      if (ac) {
        var tokens = ac.split(/\s+/);
        for (var i = 0; i < tokens.length; i += 1) {
          var tok = tokens[i];
          if (
            tok === 'current-password' ||
            tok === 'new-password' ||
            tok === 'one-time-code' ||
            tok.indexOf('cc-') === 0
          ) {
            return true;
          }
        }
      }
    } catch (_err) {
      // Defensive
    }
    return false;
  }

  // --- Console & runtime error ring buffer (isolated world) ---
  var consoleEntries = [];
  var consoleSeq = 0;

  function pushConsoleEntry(level, text, ts, source) {
    consoleSeq += 1;
    var entry = {
      seq: consoleSeq,
      level: String(level || 'log').toLowerCase(),
      text: redactText(String(text || '')),
      ts: typeof ts === 'number' && isFinite(ts) ? ts : Date.now(),
      source: source || 'console',
    };
    consoleEntries.push(entry);
    if (consoleEntries.length > MAX_CONSOLE_ENTRIES) {
      consoleEntries.splice(0, consoleEntries.length - MAX_CONSOLE_ENTRIES);
    }
  }

  function handleChannelEvent(ev) {
    try {
      var raw = ev && typeof ev.message === 'string' ? ev.message : '';
      if (!raw) return;
      var parsed = JSON.parse(raw);
      pushConsoleEntry(parsed.level, parsed.text, parsed.ts, parsed.source || 'console');
    } catch (_err) {
      // Ignore malformed events
    }
  }

  if (CHANNEL && CHANNEL !== '__DUDU_CONSOLE_' + 'CHANNEL__') {
    if (typeof window !== 'undefined' && window) {
      window.addEventListener(CHANNEL, handleChannelEvent, true);
    } else if (typeof document !== 'undefined' && document) {
      document.addEventListener(CHANNEL, handleChannelEvent, true);
    }
  }

  if (typeof window !== 'undefined' && window) {
    window.addEventListener(
      'error',
      function (ev) {
        var msg = (ev && ev.message) || 'Script error';
        var loc = ev && ev.filename ? ' (' + ev.filename + ':' + (ev.lineno || 0) + ')' : '';
        pushConsoleEntry('error', msg + loc, Date.now(), 'onerror');
      },
      true
    );
    window.addEventListener(
      'unhandledrejection',
      function (ev) {
        var reason = ev ? ev.reason : 'Unhandled promise rejection';
        var text =
          reason instanceof Error
            ? reason.stack || reason.name + ': ' + reason.message
            : String(reason);
        pushConsoleEntry('error', 'UnhandledRejection: ' + text, Date.now(), 'unhandledrejection');
      },
      true
    );
  }

  // --- Human input detection (posts only to isolated-world handler) ---
  var lastHumanNotifyMs = 0;

  function notifyHostEvent(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.duduWb && typeof handlers.duduWb.postMessage === 'function') {
        handlers.duduWb.postMessage(JSON.stringify(payload));
      }
    } catch (_err) {
      // Isolated handler may not be attached in unit tests
    }
  }

  function onHumanInput(ev) {
    if (!ev || ev.isTrusted !== true) return;
    var now = Date.now();
    if (now - lastHumanNotifyMs < 150) return;
    lastHumanNotifyMs = now;
    notifyHostEvent({ type: 'human_input', kind: ev.type, ts: now });
  }

  function matchBrowserShortcutAction(ev) {
    if (!ev || ev.altKey) return null;
    if (!(ev.metaKey || ev.ctrlKey)) return null;
    var key = String(ev.key || '');
    var code = String(ev.code || '');
    if (key === '=' || key === '+' || code === 'Equal' || code === 'NumpadAdd') {
      return 'zoom_in';
    }
    if (key === '-' || key === '_' || code === 'Minus' || code === 'NumpadSubtract') {
      return 'zoom_out';
    }
    if (key === '0' || code === 'Digit0' || code === 'Numpad0') {
      return ev.shiftKey ? 'zoom_fit' : 'zoom_reset';
    }
    var lower = key.toLowerCase();
    if (lower === 'l' && !ev.shiftKey) {
      return 'focus_address';
    }
    if (lower === 'c' && ev.shiftKey) {
      return 'toggle_annotate';
    }
    if (lower === 'r') {
      return ev.shiftKey ? 'hard_reload' : 'reload';
    }
    return null;
  }

  function onShortcutKeyDown(ev) {
    if (!ev || ev.isTrusted !== true) return;
    var action = matchBrowserShortcutAction(ev);
    if (!action) return;
    try {
      ev.preventDefault();
      ev.stopPropagation();
    } catch (_err) {
      // Defensive
    }
    notifyHostEvent({ type: 'shortcut', action: action, ts: Date.now() });
  }

  if (typeof window !== 'undefined' && window) {
    window.addEventListener('pointerdown', onHumanInput, true);
    window.addEventListener('keydown', onShortcutKeyDown, true);
    window.addEventListener('keydown', onHumanInput, true);
    window.addEventListener('wheel', onHumanInput, { capture: true, passive: true });
  }

  // --- Ref management (WeakMap, zero DOM mutation, host-synchronized monotonic epoch) ---
  var epoch = 1;
  var nextRefNum = 0;
  var lastDocHref = typeof window !== 'undefined' && window.location ? window.location.href : '';
  var elToRef = new WeakMap();
  var refToEntry = new Map();

  function invalidateRefsForEpoch(nextEpoch) {
    epoch = nextEpoch;
    elToRef = new WeakMap();
    refToEntry = new Map();
  }

  function syncRuntimeEpoch(args) {
    args = args || {};
    var curHref = typeof window !== 'undefined' && window.location ? window.location.href : '';
    if (curHref && lastDocHref && curHref !== lastDocHref) {
      lastDocHref = curHref;
      invalidateRefsForEpoch(epoch + 1);
    } else if (curHref && !lastDocHref) {
      lastDocHref = curHref;
    }

    var hostEpoch = Number(args._hostEpoch || 0);
    if (isFinite(hostEpoch) && hostEpoch > epoch) {
      invalidateRefsForEpoch(Math.floor(hostEpoch));
    }

    var refBase = Number(args._refBase || 0);
    if (isFinite(refBase) && refBase > nextRefNum) {
      nextRefNum = Math.floor(refBase);
    }
  }

  function normalizeRef(raw) {
    if (typeof raw !== 'string') return '';
    var trimmed = raw.trim();
    if (!trimmed) return '';
    if (trimmed.charAt(0) === '@') return trimmed;
    if (/^e\d+$/i.test(trimmed)) return '@' + trimmed.toLowerCase();
    return trimmed;
  }

  function assignRef(el) {
    var existing = elToRef.get(el);
    if (existing) {
      refToEntry.set(existing, { el: el, epoch: epoch });
      return existing;
    }
    nextRefNum += 1;
    var ref = '@e' + nextRefNum;
    elToRef.set(el, ref);
    refToEntry.set(ref, { el: el, epoch: epoch });
    return ref;
  }

  function makeErr(code, message, details) {
    var err = { code: code, message: message };
    if (details !== undefined) err.details = details;
    return { ok: false, error: err };
  }

  function makeOk(result) {
    return { ok: true, result: result };
  }

  // --- DOM geometry & visibility ---
  function hasRealLayout() {
    try {
      var docEl = document.documentElement;
      if (!docEl) return false;
      var r = docEl.getBoundingClientRect();
      return r.width > 0 || r.height > 0;
    } catch (_e) {
      return false;
    }
  }

  function getBounds(el) {
    try {
      var r = el.getBoundingClientRect();
      return {
        x: Math.round(r.left),
        y: Math.round(r.top),
        w: Math.round(r.width),
        h: Math.round(r.height),
      };
    } catch (_e) {
      return { x: 0, y: 0, w: 0, h: 0 };
    }
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    var cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') {
        return false;
      }
      try {
        var cs = window.getComputedStyle(cur);
        if (cs) {
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') {
            return false;
          }
          if (cs.opacity === '0') return false;
        }
      } catch (_err) {
        // Ignore
      }
      cur = cur.parentElement;
    }
    if (hasRealLayout()) {
      var b = getBounds(el);
      if (b.w <= 0 || b.h <= 0) return false;
    }
    return true;
  }

  function isElementEnabled(el) {
    if (!el) return false;
    if (el.disabled === true) return false;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return false;
    try {
      var fs = el.closest && el.closest('fieldset[disabled]');
      if (fs) {
        var firstLegend = fs.querySelector('legend');
        if (!firstLegend || !firstLegend.contains(el)) return false;
      }
    } catch (_e) {
      // Ignore
    }
    return true;
  }

  function checkObscured(el) {
    if (!hasRealLayout() || typeof document.elementFromPoint !== 'function') {
      return false;
    }
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    var cx = r.left + r.width / 2;
    var cy = r.top + r.height / 2;
    if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) {
      return false;
    }
    var hit = document.elementFromPoint(cx, cy);
    if (!hit) return false;
    if (hit === el || el.contains(hit) || hit.contains(el)) return false;
    return true;
  }

  // --- ARIA role & accessible name ---
  var INTERACTIVE_ROLES = {
    button: true,
    link: true,
    textbox: true,
    searchbox: true,
    checkbox: true,
    radio: true,
    combobox: true,
    listbox: true,
    option: true,
    switch: true,
    tab: true,
    menuitem: true,
    menuitemcheckbox: true,
    menuitemradio: true,
    slider: true,
    spinbutton: true,
  };

  var LANDMARK_OR_STRUCTURAL_ROLES = {
    heading: true,
    banner: true,
    navigation: true,
    main: true,
    contentinfo: true,
    complementary: true,
    dialog: true,
    alertdialog: true,
    form: true,
    region: true,
    img: true,
    alert: true,
    status: true,
  };

  function computeRole(el) {
    var explicit = (el.getAttribute('role') || '').trim().toLowerCase();
    if (explicit) return explicit.split(/\s+/)[0];
    var tag = (el.tagName || '').toLowerCase();
    switch (tag) {
      case 'button':
      case 'summary':
        return 'button';
      case 'a':
        return el.hasAttribute('href') ? 'link' : '';
      case 'input': {
        var type = (el.getAttribute('type') || 'text').toLowerCase().trim();
        if (type === 'hidden') return '';
        if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') {
          return 'button';
        }
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'search') return 'searchbox';
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        return 'textbox';
      }
      case 'textarea':
        return 'textbox';
      case 'select':
        return el.multiple || Number(el.getAttribute('size') || 0) > 1 ? 'listbox' : 'combobox';
      case 'option':
        return 'option';
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        return 'heading';
      case 'img':
        return 'img';
      case 'nav':
        return 'navigation';
      case 'main':
        return 'main';
      case 'header':
        return 'banner';
      case 'footer':
        return 'contentinfo';
      case 'aside':
        return 'complementary';
      case 'dialog':
        return 'dialog';
      case 'form':
        return 'form';
      case 'section':
        return el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') ? 'region' : '';
      default:
        return '';
    }
  }

  function isInteractiveElement(el, role) {
    if (role && INTERACTIVE_ROLES[role]) return true;
    var tag = (el.tagName || '').toLowerCase();
    if (tag === 'button' || tag === 'textarea' || tag === 'select' || tag === 'summary') {
      return true;
    }
    if (tag === 'a' && el.hasAttribute('href')) return true;
    if (tag === 'input' && (el.getAttribute('type') || '').toLowerCase() !== 'hidden') return true;
    if (el.isContentEditable) return true;
    var tabIndexAttr = el.getAttribute('tabindex');
    if (tabIndexAttr !== null && Number(tabIndexAttr) >= 0) return true;
    if (el.hasAttribute('onclick')) return true;
    return false;
  }

  function collapseWs(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  function computeAccessibleName(el) {
    var labelledBy = (el.getAttribute('aria-labelledby') || '').trim();
    if (labelledBy) {
      var ids = labelledBy.split(/\s+/);
      var pieces = [];
      var root = el.getRootNode ? el.getRootNode() : document;
      for (var i = 0; i < ids.length; i += 1) {
        var refEl =
          (root && root.getElementById && root.getElementById(ids[i])) ||
          document.getElementById(ids[i]);
        if (refEl) {
          var txt = collapseWs(refEl.textContent || '');
          if (txt) pieces.push(txt);
        }
      }
      if (pieces.length) return redactText(pieces.join(' ').slice(0, 160));
    }

    var ariaLabel = collapseWs(el.getAttribute('aria-label') || '');
    if (ariaLabel) return redactText(ariaLabel.slice(0, 160));

    var tag = (el.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      if (el.id) {
        try {
          var escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(el.id) : el.id;
          var labelEl = document.querySelector('label[for="' + escaped + '"]');
          if (labelEl) {
            var lt = collapseWs(labelEl.textContent || '');
            if (lt) return redactText(lt.slice(0, 160));
          }
        } catch (_e) {
          // Ignore selector escape errors
        }
      }
      var parentLabel = el.closest && el.closest('label');
      if (parentLabel) {
        var cloneText = collapseWs(parentLabel.textContent || '');
        if (cloneText) return redactText(cloneText.slice(0, 160));
      }
      var inputType = (el.getAttribute('type') || '').toLowerCase();
      if (inputType === 'submit' || inputType === 'button' || inputType === 'reset') {
        var btnVal = collapseWs(el.value || '');
        if (btnVal) return redactText(btnVal.slice(0, 160));
      }
      var ph = collapseWs(el.getAttribute('placeholder') || '');
      if (ph) return redactText(ph.slice(0, 160));
    }

    var alt = collapseWs(el.getAttribute('alt') || '');
    if (alt) return redactText(alt.slice(0, 160));

    var title = collapseWs(el.getAttribute('title') || '');
    if (title) return redactText(title.slice(0, 160));

    var text = collapseWs(el.innerText || el.textContent || '');
    return redactText(text.slice(0, 160));
  }

  function readElementValue(el, sensitive) {
    var tag = (el.tagName || '').toLowerCase();
    if (tag !== 'input' && tag !== 'textarea' && tag !== 'select' && !el.isContentEditable) {
      return undefined;
    }
    if (tag === 'input') {
      var type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'checkbox' || type === 'radio') {
        return undefined;
      }
    }
    if (sensitive) return '[masked]';
    if (tag === 'select') {
      var opt = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
      return opt ? redactText(collapseWs(opt.textContent || opt.value || '')) : '';
    }
    var raw = el.isContentEditable ? el.textContent || '' : el.value || '';
    return redactText(String(raw).slice(0, 200));
  }

  // --- Snapshot ---
  function snapshot(args) {
    args = args || {};
    var selector = typeof args.selector === 'string' ? args.selector.trim() : '';
    var maxDepth = typeof args.depth === 'number' && args.depth > 0 ? Math.min(args.depth, 32) : 14;
    var interactiveOnly = Boolean(args.interactiveOnly || args.interactive_only);

    var root = selector ? document.querySelector(selector) : document.body || document.documentElement;
    if (!root) {
      return makeErr('not_visible', selector ? 'selector not found: ' + selector : 'document has no body');
    }

    var elements = [];
    var lines = [];
    var pageUrl = redactText(window.location ? window.location.href : '');
    var pageTitle = redactText(document.title || '');
    var vw = window.innerWidth || 0;
    var vh = window.innerHeight || 0;
    lines.push(
      '- page: url=' +
        pageUrl +
        ' title=' +
        JSON.stringify(pageTitle) +
        ' epoch=' +
        epoch +
        ' viewport=' +
        vw +
        'x' +
        vh
    );

    var treeChars = lines[0].length;
    var truncated = false;

    function visit(node, depth, indentLevel) {
      if (!node || node.nodeType !== 1 || depth > maxDepth || elements.length >= MAX_ELEMENTS) {
        return;
      }
      var tag = (node.tagName || '').toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') {
        return;
      }
      if (node.hasAttribute('data-dudu-internal-mask')) {
        return;
      }

      var visible = isElementVisible(node);
      if (!visible) return;

      var role = computeRole(node);
      var interactive = isInteractiveElement(node, role);
      var isLandmark = Boolean(role && LANDMARK_OR_STRUCTURAL_ROLES[role]);
      var includeNode = interactive || (!interactiveOnly && isLandmark);
      var nextIndent = indentLevel;

      if (includeNode) {
        var name = computeAccessibleName(node);
        var sensitive = isSensitiveField(node);
        var enabled = isElementEnabled(node);
        var bounds = getBounds(node);
        var value = readElementValue(node, sensitive);
        var ref = interactive ? assignRef(node) : null;

        var entry = {
          ref: ref,
          role: role || tag,
          name: name,
          tag: tag,
          interactive: interactive,
          bounds: bounds,
          visible: visible,
          enabled: enabled,
        };
        if (value !== undefined) entry.value = value;
        if (sensitive) entry.masked = true;
        if (role === 'checkbox' || role === 'radio' || role === 'switch') {
          entry.checked = Boolean(node.checked || node.getAttribute('aria-checked') === 'true');
        }
        if (role === 'heading') {
          var m = /^h([1-6])$/.exec(tag);
          entry.level = m ? Number(m[1]) : Number(node.getAttribute('aria-level') || 2);
        }

        if (interactive || name || isLandmark) {
          elements.push(entry);
          var parts = [entry.role];
          if (name) parts.push(JSON.stringify(name));
          if (ref) parts.push('[ref=' + ref + ']');
          if (entry.level) parts.push('[level=' + entry.level + ']');
          if (sensitive) {
            parts.push('[masked]');
          } else if (value !== undefined) {
            parts.push('value=' + JSON.stringify(value));
          }
          if (!enabled) parts.push('[disabled]');
          if (entry.checked === true) parts.push('[checked]');
          var line = new Array(indentLevel + 1).join('  ') + '- ' + parts.join(' ');
          if (treeChars + line.length + 1 <= MAX_TREE_CHARS) {
            lines.push(line);
            treeChars += line.length + 1;
          } else {
            truncated = true;
          }
          nextIndent = indentLevel + 1;
        }
      }

      // Traverse open Shadow DOM if present
      if (node.shadowRoot) {
        var shadowChildren = node.shadowRoot.children;
        for (var s = 0; s < shadowChildren.length; s += 1) {
          visit(shadowChildren[s], depth + 1, nextIndent);
        }
      }

      // Traverse same-origin iframe document if accessible
      if (tag === 'iframe') {
        try {
          var idoc = node.contentDocument;
          if (idoc && idoc.body) {
            visit(idoc.body, depth + 1, nextIndent);
          }
        } catch (_crossOrigin) {
          // Cross-origin iframe: skip safely
        }
      }

      var children = node.children;
      for (var i = 0; i < children.length; i += 1) {
        visit(children[i], depth + 1, nextIndent);
      }
    }

    visit(root, 0, 0);

    return makeOk({
      url: pageUrl,
      title: pageTitle,
      epoch: epoch,
      maxRefNum: nextRefNum,
      viewport: { width: vw, height: vh },
      elements: elements,
      interactiveCount: elements.filter(function (e) {
        return e.interactive;
      }).length,
      tree: lines.join('\n'),
      truncated: truncated,
    });
  }

  // --- Target Resolution & Actionability ---
  function resolveElement(args) {
    args = args || {};
    var expectedEpoch = args.epoch !== undefined && args.epoch !== null
      ? Number(args.epoch)
      : args.expectedEpoch !== undefined && args.expectedEpoch !== null
        ? Number(args.expectedEpoch)
        : null;
    if (expectedEpoch !== null && isFinite(expectedEpoch) && expectedEpoch !== epoch) {
      return makeErr(
        'stale_ref',
        'requested epoch ' + expectedEpoch + ' does not match current epoch ' + epoch + '; capture a new snapshot'
      );
    }
    var rawRef = args.targetRef || args.ref || args.target;
    if (typeof rawRef === 'string' && rawRef.trim()) {
      var ref = normalizeRef(rawRef);
      var entry = refToEntry.get(ref);
      if (!entry) {
        return makeErr(
          'stale_ref',
          'ref ' + ref + ' not found in current snapshot (epoch ' + epoch + '); capture a new snapshot'
        );
      }
      if (entry.epoch !== epoch) {
        return makeErr(
          'stale_ref',
          'ref ' + ref + ' from epoch ' + entry.epoch + '; current epoch ' + epoch + '; capture a new snapshot'
        );
      }
      if (!entry.el || !entry.el.isConnected) {
        return makeErr(
          'stale_ref',
          'ref ' + ref + ' is no longer connected to the DOM (epoch ' + epoch + '); capture a new snapshot'
        );
      }
      return { ok: true, el: entry.el, ref: ref };
    }
    var selector = typeof args.selector === 'string' ? args.selector.trim() : '';
    if (selector) {
      var found;
      try {
        found = document.querySelector(selector);
      } catch (e) {
        return makeErr('invalid_request', 'invalid CSS selector: ' + String(e));
      }
      if (!found) {
        return makeErr('not_visible', 'selector did not match any element: ' + selector);
      }
      return { ok: true, el: found, ref: assignRef(found) };
    }
    return makeErr('invalid_request', 'operation requires ref or selector');
  }

  function ensureActionable(el, ref, opts) {
    opts = opts || {};
    if (!el || !el.isConnected) {
      return makeErr('stale_ref', 'target element is detached from DOM');
    }
    try {
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      }
    } catch (_e) {
      try {
        el.scrollIntoView();
      } catch (_e2) {
        // Ignore
      }
    }
    if (!isElementVisible(el)) {
      return makeErr('not_visible', 'target ' + (ref || el.tagName) + ' is not visible');
    }
    if (opts.requireEnabled !== false && !isElementEnabled(el)) {
      return makeErr('not_enabled', 'target ' + (ref || el.tagName) + ' is disabled');
    }
    if (opts.checkObscured !== false && checkObscured(el)) {
      return makeErr('obscured', 'target ' + (ref || el.tagName) + ' is obscured by another element');
    }
    return null;
  }

  function buildModifierInit(modifiers) {
    var init = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
    if (!Array.isArray(modifiers)) return init;
    for (var i = 0; i < modifiers.length; i += 1) {
      var m = String(modifiers[i] || '').toLowerCase();
      if (m === 'alt' || m === 'option') init.altKey = true;
      if (m === 'ctrl' || m === 'control') init.ctrlKey = true;
      if (m === 'meta' || m === 'cmd' || m === 'command') init.metaKey = true;
      if (m === 'shift') init.shiftKey = true;
    }
    return init;
  }

  // --- Actions ---
  function click(args) {
    args = args || {};
    var el = null;
    var ref = null;
    var cx = 0;
    var cy = 0;

    if (typeof args.x === 'number' && typeof args.y === 'number' && !args.targetRef && !args.ref && !args.selector) {
      cx = args.x;
      cy = args.y;
      if (typeof document.elementFromPoint === 'function') {
        el = document.elementFromPoint(cx, cy);
      }
      if (!el) {
        return makeErr('not_visible', 'no element found at coordinates (' + cx + ', ' + cy + ')');
      }
      ref = assignRef(el);
    } else {
      var resolved = resolveElement(args);
      if (!resolved.ok) return resolved;
      el = resolved.el;
      ref = resolved.ref;
      var actErr = ensureActionable(el, ref, { requireEnabled: true, checkObscured: true });
      if (actErr) return actErr;
      var rect = el.getBoundingClientRect();
      cx = rect.left + rect.width / 2;
      cy = rect.top + rect.height / 2;
    }

    var role = computeRole(el) || (el.tagName || '').toLowerCase();
    var name = computeAccessibleName(el);
    if (!args.confirmed && isDangerousClickLabel(name)) {
      return makeErr(
        'needs_confirmation',
        'clicking "' + name + '" requires explicit confirmation under D3 policy',
        { action: 'click', ref: ref, label: name, role: role }
      );
    }

    var buttonName = String(args.button || 'left').toLowerCase();
    var buttonNum = buttonName === 'right' ? 2 : buttonName === 'middle' ? 1 : 0;
    var mods = buildModifierInit(args.modifiers);
    var evInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: cx,
      clientY: cy,
      button: buttonNum,
      buttons: buttonNum === 2 ? 2 : 1,
      altKey: mods.altKey,
      ctrlKey: mods.ctrlKey,
      metaKey: mods.metaKey,
      shiftKey: mods.shiftKey,
    };

    try {
      if (typeof el.focus === 'function') el.focus();
    } catch (_e) {
      // Ignore
    }

    if (typeof PointerEvent === 'function') {
      el.dispatchEvent(new PointerEvent('pointerdown', evInit));
    }
    el.dispatchEvent(new MouseEvent('mousedown', evInit));
    if (typeof PointerEvent === 'function') {
      el.dispatchEvent(new PointerEvent('pointerup', evInit));
    }
    el.dispatchEvent(new MouseEvent('mouseup', evInit));

    if (buttonNum === 2) {
      el.dispatchEvent(new MouseEvent('contextmenu', evInit));
    } else {
      el.dispatchEvent(new MouseEvent('click', evInit));
      if (args.double) {
        el.dispatchEvent(new MouseEvent('dblclick', evInit));
      }
    }

    return makeOk({
      clicked: true,
      ref: ref,
      role: role,
      name: name,
      bounds: getBounds(el),
      epoch: epoch,
      url: redactText(window.location ? window.location.href : ''),
    });
  }

  function setNativeValue(el, nextValue) {
    var tag = (el.tagName || '').toLowerCase();
    var proto =
      tag === 'textarea'
        ? window.HTMLTextAreaElement && window.HTMLTextAreaElement.prototype
        : tag === 'input'
          ? window.HTMLInputElement && window.HTMLInputElement.prototype
          : null;
    if (proto) {
      var desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && typeof desc.set === 'function') {
        desc.set.call(el, nextValue);
        return;
      }
    }
    el.value = nextValue;
  }

  function typeText(args) {
    args = args || {};
    var text = typeof args.text === 'string' ? args.text : '';
    var resolved = resolveElement(args);
    if (!resolved.ok) return resolved;
    var el = resolved.el;
    var ref = resolved.ref;

    var actErr = ensureActionable(el, ref, { requireEnabled: true, checkObscured: true });
    if (actErr) return actErr;

    var sensitive = isSensitiveField(el);
    if (sensitive && !args.confirmed) {
      return makeErr(
        'needs_confirmation',
        'typing into sensitive field ' + ref + ' requires explicit confirmation under D3 policy',
        { action: 'type', ref: ref, sensitive: true }
      );
    }

    var tag = (el.tagName || '').toLowerCase();
    var editable = tag === 'input' || tag === 'textarea' || Boolean(el.isContentEditable);
    if (!editable) {
      return makeErr('invalid_request', 'target ' + ref + ' is not a text input or contenteditable element');
    }

    try {
      if (typeof el.focus === 'function') el.focus();
    } catch (_e) {
      // Ignore
    }

    var shouldClear = Boolean(args.clear);
    if (el.isContentEditable) {
      var prevEditable = shouldClear ? '' : String(el.textContent || '');
      el.textContent = prevEditable + text;
    } else {
      var prevVal = shouldClear ? '' : String(el.value || '');
      setNativeValue(el, prevVal + text);
    }

    var inputEv;
    if (typeof InputEvent === 'function') {
      inputEv = new InputEvent('input', {
        bubbles: true,
        cancelable: false,
        composed: true,
        data: text,
        inputType: 'insertText',
      });
    } else {
      inputEv = new Event('input', { bubbles: true, composed: true });
    }
    el.dispatchEvent(inputEv);
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

    var submitted = false;
    if (args.submit) {
      var enterInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      el.dispatchEvent(new KeyboardEvent('keydown', enterInit));
      el.dispatchEvent(new KeyboardEvent('keypress', enterInit));
      el.dispatchEvent(new KeyboardEvent('keyup', enterInit));
      var form = el.form || (el.closest && el.closest('form'));
      if (form) {
        submitted = true;
        if (typeof form.requestSubmit === 'function') {
          try {
            form.requestSubmit();
          } catch (_e) {
            form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          }
        } else {
          form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        }
      }
    }

    return makeOk({
      typed: true,
      ref: ref,
      length: text.length,
      sensitive: sensitive,
      submitted: submitted,
      epoch: epoch,
    });
  }

  function press(args) {
    args = args || {};
    var rawKey = typeof args.key === 'string' ? args.key.trim() : '';
    if (!rawKey) {
      return makeErr('invalid_request', 'press requires a non-empty key');
    }

    var el = document.activeElement || document.body || document.documentElement;
    var ref = null;
    if (args.targetRef || args.ref || args.selector) {
      var resolved = resolveElement(args);
      if (!resolved.ok) return resolved;
      el = resolved.el;
      ref = resolved.ref;
      try {
        if (typeof el.focus === 'function') el.focus();
      } catch (_e) {
        // Ignore
      }
    }
    if (!el) return makeErr('not_visible', 'no active element to dispatch key event');

    var parts = rawKey.split('+');
    var key = parts.pop() || rawKey;
    var mods = buildModifierInit(parts);
    var init = {
      key: key,
      code: key.length === 1 ? 'Key' + key.toUpperCase() : key,
      bubbles: true,
      cancelable: true,
      composed: true,
      altKey: mods.altKey,
      ctrlKey: mods.ctrlKey,
      metaKey: mods.metaKey,
      shiftKey: mods.shiftKey,
    };
    el.dispatchEvent(new KeyboardEvent('keydown', init));
    if (key.length === 1 || key === 'Enter') {
      el.dispatchEvent(new KeyboardEvent('keypress', init));
    }
    el.dispatchEvent(new KeyboardEvent('keyup', init));

    return makeOk({
      pressed: true,
      key: rawKey,
      ref: ref,
      epoch: epoch,
    });
  }

  function selectOption(args) {
    args = args || {};
    var resolved = resolveElement(args);
    if (!resolved.ok) return resolved;
    var el = resolved.el;
    var ref = resolved.ref;
    if ((el.tagName || '').toLowerCase() !== 'select') {
      return makeErr('invalid_request', 'target ' + ref + ' is not a <select> element');
    }
    var actErr = ensureActionable(el, ref, { requireEnabled: true, checkObscured: false });
    if (actErr) return actErr;

    var wanted = Array.isArray(args.values)
      ? args.values.map(String)
      : args.value !== undefined && args.value !== null
        ? [String(args.value)]
        : [];
    if (!wanted.length) {
      return makeErr('invalid_request', 'select requires value or values');
    }

    var matched = [];
    for (var i = 0; i < el.options.length; i += 1) {
      var opt = el.options[i];
      var hit = wanted.indexOf(opt.value) !== -1 || wanted.indexOf(collapseWs(opt.textContent || '')) !== -1;
      if (el.multiple) {
        opt.selected = hit;
      } else if (hit && matched.length === 0) {
        opt.selected = true;
      }
      if (hit) matched.push(opt.value);
    }
    if (!matched.length) {
      return makeErr('invalid_request', 'no matching option found for ' + wanted.join(', '));
    }
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

    return makeOk({
      selected: matched,
      ref: ref,
      epoch: epoch,
    });
  }

  function hover(args) {
    args = args || {};
    var resolved = resolveElement(args);
    if (!resolved.ok) return resolved;
    var el = resolved.el;
    var ref = resolved.ref;
    var actErr = ensureActionable(el, ref, { requireEnabled: false, checkObscured: false });
    if (actErr) return actErr;
    var r = el.getBoundingClientRect();
    var init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
    };
    if (typeof PointerEvent === 'function') {
      el.dispatchEvent(new PointerEvent('pointermove', init));
      el.dispatchEvent(new PointerEvent('pointerenter', Object.assign({}, init, { bubbles: false })));
    }
    el.dispatchEvent(new MouseEvent('mousemove', init));
    el.dispatchEvent(new MouseEvent('mouseover', init));
    el.dispatchEvent(new MouseEvent('mouseenter', Object.assign({}, init, { bubbles: false })));

    return makeOk({
      hovered: true,
      ref: ref,
      bounds: getBounds(el),
      epoch: epoch,
    });
  }

  function scroll(args) {
    args = args || {};
    var ref = null;
    if (args.targetRef || args.ref || args.selector) {
      var resolved = resolveElement(args);
      if (!resolved.ok) return resolved;
      ref = resolved.ref;
      try {
        resolved.el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      } catch (_e) {
        if (typeof resolved.el.scrollIntoView === 'function') resolved.el.scrollIntoView();
      }
    } else if (typeof args.to === 'string' && args.to.trim()) {
      var to = args.to.trim().toLowerCase();
      var maxY = Math.max(
        0,
        (document.documentElement ? document.documentElement.scrollHeight : 0) - (window.innerHeight || 0)
      );
      if (to === 'top') {
        window.scrollTo(window.scrollX || 0, 0);
      } else if (to === 'bottom') {
        window.scrollTo(window.scrollX || 0, maxY);
      } else {
        return makeErr('invalid_request', 'scroll `to` must be "top" or "bottom"');
      }
    } else {
      var dx = typeof args.dx === 'number' && isFinite(args.dx) ? args.dx : 0;
      var dy = typeof args.dy === 'number' && isFinite(args.dy) ? args.dy : 0;
      if (dx === 0 && dy === 0) {
        dy = Math.round((window.innerHeight || 600) * 0.8);
      }
      window.scrollBy(dx, dy);
    }

    var docEl = document.documentElement || document.body;
    return makeOk({
      scrolled: true,
      ref: ref,
      scrollX: Math.round(window.scrollX || window.pageXOffset || 0),
      scrollY: Math.round(window.scrollY || window.pageYOffset || 0),
      maxScrollX: Math.max(0, (docEl ? docEl.scrollWidth : 0) - (window.innerWidth || 0)),
      maxScrollY: Math.max(0, (docEl ? docEl.scrollHeight : 0) - (window.innerHeight || 0)),
      epoch: epoch,
    });
  }

  function wait(args) {
    args = args || {};
    var timeoutMs =
      typeof args.timeoutMs === 'number' && args.timeoutMs > 0
        ? Math.min(args.timeoutMs, MAX_WAIT_MS)
        : 10000;
    var wantText = typeof args.text === 'string' && args.text ? args.text : '';
    var wantGone = typeof args.gone === 'string' && args.gone ? args.gone : '';
    var wantRef = typeof (args.targetRef || args.ref) === 'string' ? normalizeRef(args.targetRef || args.ref) : '';
    var wantSelector = typeof args.selector === 'string' && args.selector.trim() ? args.selector.trim() : '';
    var wantUrlMatch = typeof args.urlMatch === 'string' && args.urlMatch ? args.urlMatch : '';
    var wantIdle = Boolean(args.idle);

    var urlRegex = null;
    if (wantUrlMatch) {
      try {
        urlRegex = new RegExp(wantUrlMatch);
      } catch (e) {
        return Promise.resolve(makeErr('invalid_request', 'invalid urlMatch regex: ' + String(e)));
      }
    }

    function checkCondition() {
      var bodyText = document.body ? document.body.innerText || document.body.textContent || '' : '';
      if (wantText && bodyText.indexOf(wantText) === -1) return false;
      if (wantGone && bodyText.indexOf(wantGone) !== -1) return false;
      if (wantRef) {
        var entry = refToEntry.get(wantRef);
        if (!entry || !entry.el || !entry.el.isConnected || !isElementVisible(entry.el)) return false;
      }
      if (wantSelector) {
        var el = document.querySelector(wantSelector);
        if (!el || !isElementVisible(el)) return false;
      }
      if (urlRegex && !urlRegex.test(window.location ? window.location.href : '')) return false;
      return true;
    }

    var start = Date.now();
    if (!wantIdle && checkCondition()) {
      return Promise.resolve(makeOk({ matched: true, waitedMs: 0, epoch: epoch }));
    }

    return new Promise(function (resolve) {
      var lastMutation = Date.now();
      var observer = null;
      if (wantIdle && typeof MutationObserver === 'function' && document.documentElement) {
        observer = new MutationObserver(function () {
          lastMutation = Date.now();
        });
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
      }

      var timer = setInterval(function () {
        var now = Date.now();
        var elapsed = now - start;
        var condOk = checkCondition();
        var idleOk = !wantIdle || now - lastMutation >= 300;
        if (condOk && idleOk) {
          clearInterval(timer);
          if (observer) observer.disconnect();
          resolve(makeOk({ matched: true, waitedMs: elapsed, epoch: epoch }));
          return;
        }
        if (elapsed >= timeoutMs) {
          clearInterval(timer);
          if (observer) observer.disconnect();
          resolve(makeErr('timeout', 'wait condition not satisfied within ' + timeoutMs + 'ms'));
        }
      }, 50);
    });
  }

  function getConsole(args) {
    args = args || {};
    var since = typeof args.since === 'number' && isFinite(args.since) ? args.since : 0;
    var limit =
      typeof args.limit === 'number' && args.limit > 0
        ? Math.min(Math.floor(args.limit), MAX_CONSOLE_ENTRIES)
        : 100;
    var levels = null;
    if (Array.isArray(args.level) && args.level.length > 0) {
      levels = {};
      for (var i = 0; i < args.level.length; i += 1) {
        levels[String(args.level[i] || '').toLowerCase().trim()] = true;
      }
    }

    var filtered = [];
    for (var j = 0; j < consoleEntries.length; j += 1) {
      var item = consoleEntries[j];
      if (item.seq <= since) continue;
      if (levels && !levels[item.level]) continue;
      filtered.push(item);
    }
    if (filtered.length > limit) {
      filtered = filtered.slice(filtered.length - limit);
    }

    return makeOk({
      entries: filtered,
      cursor: consoleSeq,
      total: consoleEntries.length,
    });
  }

  // --- Secret masking for screenshots (recursive: light DOM + open Shadow DOM + same-origin iframes + fail-closed cross-origin/depth/transform redaction) ---
  var activeMasks = [];

  function clearActiveMasks() {
    for (var i = 0; i < activeMasks.length; i += 1) {
      try {
        if (activeMasks[i].parentNode) activeMasks[i].parentNode.removeChild(activeMasks[i]);
      } catch (_e) {
        // Ignore
      }
    }
    activeMasks = [];
  }

  // Visual-only visibility check: NEVER treats `aria-hidden="true"` as hidden because
  // aria-hidden elements remain visually painted on screen and visible in screenshots!
  function isNodeVisuallyRendered(el, ownerWin) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    var win = ownerWin || (el.ownerDocument && el.ownerDocument.defaultView) || window;
    var cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute && cur.hasAttribute('hidden')) {
        return false;
      }
      try {
        var cs = win && win.getComputedStyle ? win.getComputedStyle(cur) : null;
        if (cs) {
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') {
            return false;
          }
          if (cs.opacity === '0') return false;
        }
      } catch (_err) {
        // Ignore
      }
      if (cur.parentElement) {
        cur = cur.parentElement;
      } else if (cur.parentNode && cur.parentNode.host) {
        cur = cur.parentNode.host;
      } else {
        break;
      }
    }
    return true;
  }

  function appendMaskRect(left, top, width, height, reason) {
    if (!isFinite(left) || !isFinite(top) || !isFinite(width) || !isFinite(height)) return false;
    if (!(width > 0 && height > 0)) return false;
    var mask = document.createElement('div');
    mask.setAttribute('data-dudu-internal-mask', '1');
    if (reason) mask.setAttribute('data-dudu-mask-reason', reason);
    mask.style.cssText =
      'position:fixed;left:' +
      left +
      'px;top:' +
      top +
      'px;width:' +
      width +
      'px;height:' +
      height +
      'px;background:#111;z-index:2147483647;pointer-events:none;border-radius:2px;';
    (document.body || document.documentElement).appendChild(mask);
    activeMasks.push(mask);
    return true;
  }

  function intersectClipRect(r, clip) {
    var left = r.left;
    var top = r.top;
    var right = r.left + r.width;
    var bottom = r.top + r.height;
    if (clip) {
      if (left < clip.left) left = clip.left;
      if (top < clip.top) top = clip.top;
      if (right > clip.right) right = clip.right;
      if (bottom > clip.bottom) bottom = clip.bottom;
    }
    return {
      left: left,
      top: top,
      width: right - left,
      height: bottom - top,
    };
  }

  function parseAxisAlignedTransformScale(transformStr) {
    if (!transformStr || transformStr === 'none') {
      return { ok: true, sx: 1, sy: 1 };
    }
    var trimmed = String(transformStr).trim();
    if (/^matrix3d\(/i.test(trimmed)) {
      return { ok: false, sx: 1, sy: 1 };
    }
    var mMat = /^matrix\(\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^,]+),/i.exec(trimmed);
    if (mMat) {
      var a = parseFloat(mMat[1]);
      var b = parseFloat(mMat[2]);
      var c = parseFloat(mMat[3]);
      var d = parseFloat(mMat[4]);
      if (!isFinite(a) || !isFinite(b) || !isFinite(c) || !isFinite(d)) {
        return { ok: false, sx: 1, sy: 1 };
      }
      // Reject rotation / skew / reflection: cannot map axis-aligned inner rects safely.
      if (Math.abs(b) > 1e-3 || Math.abs(c) > 1e-3 || a <= 0 || d <= 0) {
        return { ok: false, sx: 1, sy: 1 };
      }
      return { ok: true, sx: a, sy: d };
    }
    var mScale = /^scale\(\s*([^,\s)]+)(?:\s*,\s*([^,\s)]+))?\s*\)$/i.exec(trimmed);
    if (mScale) {
      var sx = parseFloat(mScale[1]);
      var sy = mScale[2] !== undefined ? parseFloat(mScale[2]) : sx;
      if (!isFinite(sx) || !isFinite(sy) || sx <= 0 || sy <= 0) {
        return { ok: false, sx: 1, sy: 1 };
      }
      return { ok: true, sx: sx, sy: sy };
    }
    // Any other transform (rotate, skew, translate+rotate, etc.): fail-closed.
    return { ok: false, sx: 1, sy: 1 };
  }

  function resolveIframeCoordinateMap(iframeEl, ownerWin, ir, parentScaleX, parentScaleY) {
    var cs = null;
    try {
      cs = ownerWin && ownerWin.getComputedStyle ? ownerWin.getComputedStyle(iframeEl) : null;
    } catch (_e) {
      cs = null;
    }

    var borderLeft = cs ? parseFloat(cs.borderLeftWidth) || 0 : 0;
    var borderTop = cs ? parseFloat(cs.borderTopWidth) || 0 : 0;
    var padLeft = cs ? parseFloat(cs.paddingLeft) || 0 : 0;
    var padTop = cs ? parseFloat(cs.paddingTop) || 0 : 0;

    // Inspect the iframe itself AND every ancestor element (crossing open Shadow DOM hosts):
    // if ANY ancestor has a non-axis-aligned transform (rotate / skew / matrix3d), fail closed
    // by masking the entire iframe bounding box.
    var accumScaleX = 1;
    var accumScaleY = 1;
    var cur = iframeEl;
    while (cur && cur.nodeType === 1) {
      var curCs = null;
      try {
        curCs = ownerWin && ownerWin.getComputedStyle ? ownerWin.getComputedStyle(cur) : null;
      } catch (_e) {
        curCs = null;
      }
      if (curCs) {
        var tf = parseAxisAlignedTransformScale(curCs.transform);
        if (!tf.ok) {
          return {
            ok: false,
            reason: cur === iframeEl ? 'transformed-iframe' : 'transformed-iframe-ancestor',
          };
        }
        var zMul = 1;
        if (
          curCs.zoom !== undefined &&
          curCs.zoom !== null &&
          curCs.zoom !== '' &&
          curCs.zoom !== 'normal'
        ) {
          var rawZoom = String(curCs.zoom).trim();
          var z = rawZoom.charAt(rawZoom.length - 1) === '%'
            ? parseFloat(rawZoom) / 100
            : parseFloat(rawZoom);
          if (!isFinite(z) || z <= 0) {
            return { ok: false, reason: 'unreliable-iframe-zoom' };
          }
          zMul = z;
        }
        accumScaleX *= tf.sx * zMul;
        accumScaleY *= tf.sy * zMul;
      }
      if (cur.parentElement) {
        cur = cur.parentElement;
      } else if (cur.parentNode && cur.parentNode.host) {
        cur = cur.parentNode.host;
      } else {
        break;
      }
    }

    // Prefer measured layout-to-rendered ratio when offsetWidth/offsetHeight are populated
    // (automatically captures cumulative axis-aligned CSS transform scale & zoom in real browsers);
    // fall back to accumulated parsed CSS transform + zoom when layout metrics are zero.
    var localScaleX = accumScaleX;
    var localScaleY = accumScaleY;
    if (
      typeof iframeEl.offsetWidth === 'number' &&
      iframeEl.offsetWidth > 0 &&
      typeof iframeEl.offsetHeight === 'number' &&
      iframeEl.offsetHeight > 0
    ) {
      localScaleX = ir.width / iframeEl.offsetWidth;
      localScaleY = ir.height / iframeEl.offsetHeight;
    }

    var totalScaleX = parentScaleX * localScaleX;
    var totalScaleY = parentScaleY * localScaleY;
    if (
      !isFinite(totalScaleX) ||
      !isFinite(totalScaleY) ||
      totalScaleX <= 0 ||
      totalScaleY <= 0
    ) {
      return { ok: false, reason: 'unreliable-iframe-scale' };
    }

    return {
      ok: true,
      scaleX: totalScaleX,
      scaleY: totalScaleY,
      contentInsetX: (borderLeft + padLeft) * totalScaleX,
      contentInsetY: (borderTop + padTop) * totalScaleY,
    };
  }

  function maskSecrets(enabled) {
    clearActiveMasks();
    if (!enabled) return makeOk({ masked: 0, crossOriginFramesMasked: 0 });

    var count = 0;
    var crossOriginFramesMasked = 0;
    var MAX_MASK_DEPTH = 16;
    var failError = null;

    function visitNode(node, ownerWin, offsetX, offsetY, scaleX, scaleY, clipRect, depth) {
      if (!node || failError) return;
      if (depth > MAX_MASK_DEPTH) {
        // Fail closed: NEVER silently skip deep subtrees that may contain unmasked secrets!
        failError = makeErr(
          'policy_denied',
          'secret masking exceeded maximum DOM/iframe nesting depth (' + MAX_MASK_DEPTH + ')'
        );
        return;
      }

      if (node.nodeType === 1) {
        if (node.getAttribute && node.getAttribute('data-dudu-internal-mask') === '1') {
          return;
        }
        if (!isNodeVisuallyRendered(node, ownerWin)) {
          return;
        }

        var tag = (node.tagName || '').toLowerCase();

        // Recurse into same-origin iframes (with border/padding/transform/zoom scaling)
        // or fail-closed mask unreadable cross-origin / non-axis-aligned transformed iframes.
        if (tag === 'iframe') {
          var ir = null;
          try {
            ir = node.getBoundingClientRect();
          } catch (_e) {
            failError = makeErr('policy_denied', 'failed measuring iframe bounds during secret masking');
            return;
          }
          if (!ir || !isFinite(ir.left) || !isFinite(ir.top) || !isFinite(ir.width) || !isFinite(ir.height)) {
            failError = makeErr('policy_denied', 'iframe returned non-finite bounds during secret masking');
            return;
          }
          if (ir.width <= 0 || ir.height <= 0) return;

          var frameTopRect = {
            left: offsetX + ir.left * scaleX,
            top: offsetY + ir.top * scaleY,
            width: ir.width * scaleX,
            height: ir.height * scaleY,
          };
          var clippedFrame = intersectClipRect(frameTopRect, clipRect);
          if (clippedFrame.width <= 0 || clippedFrame.height <= 0) return;

          var idoc = null;
          var iwin = null;
          var crossOrigin = false;
          try {
            idoc = node.contentDocument;
            iwin = node.contentWindow;
            if (idoc) {
              void idoc.location;
            } else {
              crossOrigin = true;
            }
          } catch (_crossErr) {
            crossOrigin = true;
          }

          if (crossOrigin) {
            if (
              appendMaskRect(
                clippedFrame.left,
                clippedFrame.top,
                clippedFrame.width,
                clippedFrame.height,
                'cross-origin-iframe'
              )
            ) {
              count += 1;
              crossOriginFramesMasked += 1;
            }
            return;
          }

          var coordMap = resolveIframeCoordinateMap(node, ownerWin, ir, scaleX, scaleY);
          if (!coordMap.ok) {
            // Non-axis-aligned transform / unreliable zoom: fail-closed by masking entire iframe box.
            if (
              appendMaskRect(
                clippedFrame.left,
                clippedFrame.top,
                clippedFrame.width,
                clippedFrame.height,
                coordMap.reason || 'transformed-iframe'
              )
            ) {
              count += 1;
            }
            return;
          }

          if (idoc && (idoc.body || idoc.documentElement)) {
            var nextClip = {
              left: clippedFrame.left,
              top: clippedFrame.top,
              right: clippedFrame.left + clippedFrame.width,
              bottom: clippedFrame.top + clippedFrame.height,
            };
            visitNode(
              idoc.body || idoc.documentElement,
              iwin || ownerWin,
              frameTopRect.left + coordMap.contentInsetX,
              frameTopRect.top + coordMap.contentInsetY,
              coordMap.scaleX,
              coordMap.scaleY,
              nextClip,
              depth + 1
            );
          }
          return;
        }

        // Mask sensitive fields (password, autocomplete secrets, [data-dudu-secret])
        if (isSensitiveField(node)) {
          var sr = null;
          try {
            sr = node.getBoundingClientRect();
          } catch (_e) {
            failError = makeErr('policy_denied', 'failed measuring sensitive element bounds');
            return;
          }
          if (!sr || !isFinite(sr.left) || !isFinite(sr.top) || !isFinite(sr.width) || !isFinite(sr.height)) {
            failError = makeErr('policy_denied', 'sensitive element returned non-finite bounds');
            return;
          }
          if (sr.width > 0 && sr.height > 0) {
            var shifted = {
              left: offsetX + sr.left * scaleX,
              top: offsetY + sr.top * scaleY,
              width: sr.width * scaleX,
              height: sr.height * scaleY,
            };
            var clipped = intersectClipRect(shifted, clipRect);
            if (
              appendMaskRect(
                clipped.left,
                clipped.top,
                clipped.width,
                clipped.height,
                'sensitive-field'
              )
            ) {
              count += 1;
            }
          }
          if (node.hasAttribute && node.hasAttribute('data-dudu-secret')) {
            return;
          }
        }

        // Traverse open Shadow DOM recursively
        if (node.shadowRoot) {
          var shadowChildren = node.shadowRoot.children;
          for (var s = 0; s < shadowChildren.length; s += 1) {
            visitNode(shadowChildren[s], ownerWin, offsetX, offsetY, scaleX, scaleY, clipRect, depth + 1);
            if (failError) return;
          }
        }
      }

      var children = node.children;
      if (children) {
        for (var c = 0; c < children.length; c += 1) {
          visitNode(children[c], ownerWin, offsetX, offsetY, scaleX, scaleY, clipRect, depth + 1);
          if (failError) return;
        }
      }
    }

    var root = document.body || document.documentElement;
    if (root) {
      visitNode(root, window, 0, 0, 1, 1, null, 0);
    }

    if (failError) {
      clearActiveMasks();
      return failError;
    }

    return makeOk({
      masked: count,
      crossOriginFramesMasked: crossOriginFramesMasked,
    });
  }

  function getElementRect(args) {
    var resolved = resolveElement(args);
    if (!resolved.ok) return resolved;
    var actErr = ensureActionable(resolved.el, resolved.ref, {
      requireEnabled: false,
      checkObscured: false,
    });
    if (actErr) return actErr;
    return makeOk({
      ref: resolved.ref,
      bounds: getBounds(resolved.el),
      viewport: { width: window.innerWidth || 0, height: window.innerHeight || 0 },
    });
  }

  function dispatch(op, args) {
    try {
      syncRuntimeEpoch(args);
      switch (op) {
        case 'snapshot':
          return snapshot(args);
        case 'click':
          return click(args);
        case 'type':
          return typeText(args);
        case 'press':
          return press(args);
        case 'select':
          return selectOption(args);
        case 'hover':
          return hover(args);
        case 'scroll':
          return scroll(args);
        case 'wait':
          return wait(args);
        case 'console':
          return getConsole(args);
        case 'maskSecrets':
          return maskSecrets(Boolean(args && args.enabled));
        case 'getElementRect':
          return getElementRect(args);
        default:
          return makeErr('invalid_request', 'unsupported runtime op: ' + String(op));
      }
    } catch (err) {
      return makeErr('invalid_request', 'runtime error: ' + (err && err.message ? err.message : String(err)));
    }
  }

  var api = Object.freeze({
    version: 1,
    dispatch: dispatch,
    snapshot: snapshot,
    click: click,
    type: typeText,
    press: press,
    select: selectOption,
    hover: hover,
    scroll: scroll,
    wait: wait,
    console: getConsole,
    maskSecrets: maskSecrets,
    getElementRect: getElementRect,
    redactText: redactText,
    isSensitiveField: isSensitiveField,
    isDangerousClickLabel: isDangerousClickLabel,
  });

  // Attached ONLY inside the isolated WKContentWorld (never visible in pageWorld).
  Object.defineProperty(globalThis, '__duduPageRuntime', {
    value: api,
    enumerable: false,
    configurable: false,
    writable: false,
  });
})();
