/* ZishuChat: fills "data-apk" buttons with the live APK link that the admin panel saves (Firestore config/app).
   Usage on any page:  <a class="btn" data-apk href="download.html">Download</a>   and   <span data-apk-version></span>
   If the link cannot be loaded the button keeps its normal href (the download page). */
(function () {
  var P = "zishu-chat", K = "AIzaSyBbvNQh58euLimEMa8oj0PHzFs2Ofh2WFA";
  var url = "https://firestore.googleapis.com/v1/projects/" + P + "/databases/(default)/documents/config/app?key=" + K;
  window.ZishuApk = new Promise(function (resolve) {
    fetch(url).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      if (!d || !d.fields) return resolve(null);
      var f = d.fields, g = function (k) { return f[k] && (f[k].stringValue || ""); };
      var link = g("apkUrl");
      if (!/^https:\/\//.test(link)) return resolve(null);
      resolve({ url: link, version: g("version"), notes: g("notes"), size: g("size"), updated: f.updatedAt && f.updatedAt.timestampValue });
    }).catch(function () { resolve(null); });
  });
  window.ZishuApk.then(function (a) {
    if (!a) return;
    [].forEach.call(document.querySelectorAll("[data-apk]"), function (el) { el.href = a.url; el.setAttribute("rel", "noopener"); });
    [].forEach.call(document.querySelectorAll("[data-apk-version]"), function (el) { el.textContent = a.version; });
  });
})();
