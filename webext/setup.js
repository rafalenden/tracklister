// The page that says whether the extension can reach the Tracklister app, and what to
// do if not. Only in browsers other than Safari, where the two come together.
const ext = globalThis.browser ?? globalThis.chrome;

const show = (state) => (document.body.dataset.state = state);

async function look() {
  const { os } = await ext.runtime.getPlatformInfo();
  if (os !== 'mac') return show('elsewhere');
  const reply = await ext.runtime.sendMessage({ type: 'hello' }).catch(() => null);
  show(reply?.ok ? 'ready' : 'missing');
  // The app may be installed or set up while this page is open.
  if (!reply?.ok) setTimeout(look, 2000);
}

look();
