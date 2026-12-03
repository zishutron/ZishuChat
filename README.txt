ZishuChat website (static, no build step)

Pages
  index.html             home
  privacy.html           Privacy Policy
  terms.html             Terms of Service
  download.html          Download page (live version, notes, install steps)
  support.html           Support and contact
  about-zishutron.html   About ZishuTron
  developer.html         About the developer

Folders
  css/style.css          all styling (colors are CSS variables at the top)
  js/main.js             interactions (menu, download button, copy buttons, customizer)
  assets/img/            screenshots (webp), logo, favicon, developer photo

Download link
  Set it in the admin panel: open /admin.html > App download > paste the APK link, the version name and the
  release notes > Save. All "Download" buttons on the website (home page and download.html) use that link.
  When a new version comes, open the same screen and replace the link and the version.
  (Fallback: var DOWNLOAD_URL in js/main.js is used only if the live link cannot be loaded.)

Run locally: double-click index.html.
Host: upload the whole folder to GitHub Pages, Netlify, Cloudflare Pages or any hosting.
