/*
 * Google ドライブとの受け渡し（ログイン・ファイル選択画面・読み取り・保存）。権限は drive.file だけ。
 */
const Drive = (() => {
  const SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const API = 'https://www.googleapis.com/drive/v3/files/';
  const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
  const FOLDER = 'application/vnd.google-apps.folder';
  const configured = Object.values(DRIVE_CONFIG).every(v => v);
  let token = '';
  let expires = 0;
  let loggedIn = false;

  const notLoaded = () => new Error('Google の部品を読み込めていません。ページを再読み込みしてください');

  // ログインの小窓は、ボタンを押した直後でないとブラウザに止められるので、他の待ちより先に呼ぶ。
  // prompt を渡すと、期限内でもログインし直す
  function login(prompt) {
    if (prompt === undefined && token && Date.now() < expires) return Promise.resolve();
    if (!window.google?.accounts?.oauth2) return Promise.reject(notLoaded());
    return new Promise((resolve, reject) => {
      google.accounts.oauth2.initTokenClient({
        client_id: DRIVE_CONFIG.clientId,
        scope: SCOPE,
        callback: res => {
          if (res.error) return reject(new Error('ログインできませんでした: ' + JSON.stringify(res)));
          if (!google.accounts.oauth2.hasGrantedAllScopes(res, SCOPE)) {
            return reject(new Error('ログインできませんでした: ドライブの利用が許可されていません'));
          }
          token = res.access_token;
          expires = Date.now() + (res.expires_in - 60) * 1000;
          loggedIn = true;
          resolve();
        },
        error_callback: err => reject(new Error(`ログインできませんでした: ${err.type} ${err.message}`)),
      }).requestAccessToken({ prompt: prompt ?? (loggedIn ? '' : 'select_account') });
    });
  }

  async function request(url, options = {}) {
    const res = await fetch(url, { ...options, headers: { ...options.headers, Authorization: 'Bearer ' + token } });
    if (res.status === 401) token = '';
    if (!res.ok) throw new Error(`HTTP ${res.status} ${await res.text()}`);
    return res;
  }

  // マイドライブ・共有ドライブ・「共有アイテム」の3画面を持つ選択画面。取り消しは null
  async function pick(title, { folder = false, multi = false } = {}) {
    await login();
    if (!window.gapi) throw notLoaded();
    await new Promise((resolve, reject) => gapi.load('picker', { callback: resolve, onerror: () => reject(notLoaded()) }));
    const view = () => {
      const v = new google.picker.DocsView().setIncludeFolders(true);
      v.setMimeTypes(folder ? FOLDER : 'application/pdf');
      if (folder) v.setSelectFolderEnabled(true);
      return v;
    };
    return new Promise((resolve, reject) => {
      const builder = new google.picker.PickerBuilder()
        .setTitle(title)
        .setAppId(DRIVE_CONFIG.appId)
        .setDeveloperKey(DRIVE_CONFIG.apiKey)
        .setOAuthToken(token)
        .addView(view().setParent('root'))
        .addView(view().setEnableDrives(true))
        .addView(view().setOwnedByMe(false))
        .setCallback(data => {
          const action = data[google.picker.Response.ACTION];
          if (action === google.picker.Action.PICKED) resolve(data[google.picker.Response.DOCUMENTS]);
          else if (action === google.picker.Action.CANCEL) resolve(null);
          else if (action === google.picker.Action.ERROR) reject(new Error('選択画面のエラー: ' + JSON.stringify(data)));
        });
      if (multi) builder.enableFeature(google.picker.Feature.MULTISELECT_ENABLED);
      builder.build().setVisible(true);
    });
  }

  const read = async id => (await request(`${API}${id}?alt=media&supportsAllDrives=true`)).arrayBuffer();

  // id があればそのファイルの中身を入れ替え、なければ parent のフォルダ（省けばマイドライブ直下）に name で作る。
  // 近道：再開可能アップロードで一度に送り、途切れたときの続きからの再開はしない。大きい PDF で失敗が出たら直す
  async function upload(bytes, { id, name, parent }) {
    const query = '?uploadType=resumable&supportsAllDrives=true&fields=id,name,webViewLink';
    const session = await request(UPLOAD + (id ? '/' + id : '') + query, {
      method: id ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'application/pdf' },
      body: JSON.stringify(id ? {} : { name, parents: parent && [parent], mimeType: 'application/pdf' }),
    });
    const res = await request(session.headers.get('Location'), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/pdf' },
      body: bytes,
    });
    return res.json();
  }

  return { configured, login, pick, read, upload };
})();
