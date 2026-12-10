/* dudu Workbench Page-World Console Hook (zero global pollution).
 *
 * Injected at document-start in WKContentWorld.pageWorld.
 * Forwards console.{log,info,warn,error,debug} calls to the isolated runtime
 * WKContentWorld using ErrorEvent(channel, { message }) whose `message` is a
 * native C++ DOMString readable across WKContentWorlds without exposing any
 * global variables, DOM mutations, or webkit.messageHandlers to page scripts.
 */
(function () {
  var CHANNEL = '__DUDU_CONSOLE_CHANNEL__';
  if (!CHANNEL || CHANNEL === '__DUDU_CONSOLE_' + 'CHANNEL__') {
    return;
  }

  var MAX_TEXT = 2048;

  function safeFormatArg(arg) {
    if (arg === null) return 'null';
    if (arg === undefined) return 'undefined';
    var t = typeof arg;
    if (t === 'string') return arg;
    if (t === 'number' || t === 'boolean' || t === 'bigint') return String(arg);
    if (t === 'symbol') return arg.toString();
    if (t === 'function') return '[Function ' + (arg.name || 'anonymous') + ']';
    if (arg instanceof Error) {
      return arg.stack ? String(arg.stack) : (arg.name + ': ' + arg.message);
    }
    try {
      var seen = new WeakSet();
      return JSON.stringify(arg, function (_k, v) {
        if (typeof v === 'object' && v !== null) {
          if (seen.has(v)) return '[Circular]';
          seen.add(v);
        }
        return v;
      });
    } catch (_err) {
      try {
        return String(arg);
      } catch (_e2) {
        return '[Unserializable]';
      }
    }
  }

  function emit(level, args) {
    try {
      var parts = [];
      for (var i = 0; i < args.length; i += 1) {
        parts.push(safeFormatArg(args[i]));
      }
      var text = parts.join(' ');
      if (text.length > MAX_TEXT) {
        text = text.slice(0, MAX_TEXT) + '...';
      }
      var payload = JSON.stringify({
        level: level,
        text: text,
        ts: Date.now(),
        source: 'console',
      });
      var ev = new ErrorEvent(CHANNEL, { message: payload });
      var target = typeof document !== 'undefined' && document ? document : window;
      target.dispatchEvent(ev);
    } catch (_ignore) {
      // Never break page execution
    }
  }

  var methods = ['log', 'info', 'warn', 'error', 'debug'];
  var c = typeof console !== 'undefined' ? console : null;
  if (!c) return;

  for (var i = 0; i < methods.length; i += 1) {
    (function (level) {
      var orig = c[level];
      if (typeof orig !== 'function') return;
      try {
        c[level] = function () {
          emit(level, arguments);
          return orig.apply(c, arguments);
        };
      } catch (_err) {
        // Ignore frozen console objects
      }
    })(methods[i]);
  }
})();
