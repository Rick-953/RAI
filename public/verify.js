// verify.js — CRF 纯前端验签（WebCrypto ECDSA P-256）
// 规范化规则与 CRF-FORMAT.md 完全一致：UTF-8 → 统一 \n → 剔除 signature/verify 两行 → SHA-256
(function () {
  'use strict';
  var SIG_RE = /<!--\s*crf-signature:\s*v1\.([^.\s]+)\.([A-Za-z0-9_-]+)\.(\d+)\s*-->/;
  var JSON_SIG_RE = /"crf_signature"\s*:\s*"v1\.([^."]+)\.([A-Za-z0-9_-]+)\.(\d+)"/;
  var PUBLIC_KEY_URL = new URL('api/crf/public-key', document.baseURI);
  var MAX_METADATA_LENGTH = 240;
  var drop = document.getElementById('drop');
  var fileInput = document.getElementById('file');
  var resultBox = document.getElementById('result');
  var errBox = document.getElementById('err');
  var latestRead = 0;

  function detectFormat(text) {
    return text.replace(/^\uFEFF/, '').trimStart().charAt(0) === '{' ? 'json' : 'crf';
  }
  function normalizeCrf(text) {
    return text.replace(/\r\n?/g, '\n').split('\n')
      .filter(function (l) { return !l.startsWith('<!-- crf-signature:') && !l.startsWith('<!-- crf-verify:'); })
      .join('\n');
  }
  function normalizeJson(text) {
    return text.replace(/\r\n?/g, '\n').split('\n')
      .filter(function (l) { return l.indexOf('"crf_signature"') === -1 && l.indexOf('"crf_verify"') === -1; })
      .join('\n');
  }
  function sha256Hex(str) {
    var bytes = new TextEncoder().encode(str);
    return crypto.subtle.digest('SHA-256', bytes).then(function (buf) {
      return Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    });
  }
  function b64urlToBytes(b64url) {
    var b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function pemToCryptoKey(pem) {
    var b64 = pem.replace(/-----BEGIN PUBLIC KEY-----/, '').replace(/-----END PUBLIC KEY-----/, '').replace(/\s+/g, '');
    var der = b64urlToBytes(b64.replace(/\+/g, '-').replace(/\//g, '_'));
    return crypto.subtle.importKey('spki', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  }
  function metaOf(text, isJson) {
    function grab(k) {
      var m = text.match(new RegExp('<!--\\s*' + k + ':\\s*([^\\r\\n]+?)\\s*-->'));
      return m ? m[1].trim() : null;
    }
    if (isJson) {
      try {
        var doc = JSON.parse(text);
        return { title: doc.title, model: doc.model, source: doc.source };
      } catch (e) { return {}; }
    }
    return { title: grab('title'), model: grab('model'), source: grab('source') };
  }

  function show(kind, icon, label, detail, note) {
    var badge = document.createElement('div');
    badge.className = 'badge ' + kind;
    var heading = document.createElement('b');
    heading.textContent = label;
    badge.append(icon + ' ', heading, detail || '');
    if (note) badge.append(document.createElement('br'), note);
    resultBox.replaceChildren(badge);
    resultBox.style.display = 'block';
  }
  function showMeta(meta, ts) {
    var box = document.createElement('div');
    box.className = 'meta';
    var date = new Date(ts * 1000);
    var fields = [
      ['标题', meta.title], ['模型', meta.model], ['来源', meta.source],
      ['导出时间', ts && Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN') : '']
    ];
    fields.forEach(function (field) {
      var value = typeof field[1] === 'string' ? field[1].trim() : '';
      if (!value) return;
      if (value.length > MAX_METADATA_LENGTH) {
        value = value.slice(0, MAX_METADATA_LENGTH).replace(/[\uD800-\uDBFF]$/, '') + '…';
      }
      var row = document.createElement('div');
      var label = document.createElement('b');
      label.textContent = field[0];
      row.append(label, document.createTextNode('：' + value));
      box.append(row);
    });
    if (box.childElementCount) resultBox.append(box);
  }

  function verify(text, readId) {
    var isJson = detectFormat(text) === 'json';
    var m = isJson ? text.match(JSON_SIG_RE) : text.match(SIG_RE);
    var meta = metaOf(text, isJson);
    if (!m) {
      show('warn', '⚠️', '该文件无官方签名', '，无法确认内容是否被篡改。', '可能为旧版导出或第三方对话文件。');
      showMeta(meta);
      return;
    }
    var keyId = m[1], sigB64 = m[2], ts = m[3];
    sha256Hex(isJson ? normalizeJson(text) : normalizeCrf(text)).then(function (hash) {
      var payload = hash + '.' + ts;
      return fetch(PUBLIC_KEY_URL)
        .then(function (r) { return r.json(); })
        .then(function (data) {
          var key = data.keys.filter(function (k) { return k.keyId === keyId; })[0];
          if (!key) throw new Error('未知的 keyId: ' + keyId);
          return pemToCryptoKey(key.pem);
        })
        .then(function (cryptoKey) {
          return crypto.subtle.verify(
            { name: 'ECDSA', hash: 'SHA-256' },
            cryptoKey,
            b64urlToBytes(sigB64),
            new TextEncoder().encode(payload)
          );
        })
        .then(function (ok) {
          if (readId !== latestRead) return;
          if (ok) {
            var label = typeof meta.source === 'string' && meta.source.indexOf('thirdparty') === 0
              ? '官方导出 · 内容未被篡改'
              : '官方认证 · 内容未被篡改';
            show('ok', '✓', label);
          } else {
            show('bad', '❌', '签名无效：文件已被篡改', '，不是 RAI 官方导出的原始内容。');
          }
          showMeta(meta, Number(ts));
        });
    }).catch(function (e) {
      if (readId !== latestRead) return;
      errBox.style.display = 'block';
      errBox.textContent = '验证失败：' + e.message;
    });
  }

  function readAndVerify(file) {
    if (!file) return;
    var readId = ++latestRead;
    errBox.style.display = 'none';
    resultBox.style.display = 'none';
    var reader = new FileReader();
    reader.onload = function () {
      if (readId === latestRead) verify(String(reader.result || ''), readId);
    };
    reader.onerror = function () {
      if (readId !== latestRead) return;
      errBox.style.display = 'block';
      errBox.textContent = '读取文件失败';
    };
    reader.readAsText(file, 'utf-8');
  }

  drop.addEventListener('click', function () { fileInput.click(); });
  drop.addEventListener('dragover', function (e) { e.preventDefault(); drop.classList.add('drag'); });
  drop.addEventListener('dragleave', function () { drop.classList.remove('drag'); });
  drop.addEventListener('drop', function (e) {
    e.preventDefault();
    drop.classList.remove('drag');
    readAndVerify(e.dataTransfer.files[0]);
  });
  fileInput.addEventListener('change', function () {
    readAndVerify(fileInput.files[0]);
    fileInput.value = '';
  });
})();
