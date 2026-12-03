#!/usr/bin/env node
// v18 test (v15.4): admin order cards mobile-friendly — short link, status pill, stacked layout.
// Lamba URL card mein deewar nahi banata (visible text mein tail nahi), Video button mein poora link rehta hai.
// Run: node test-v18.js (from ~/workspace/smm-v13-work)
let pass = 0, fail = 0;
function t(name, cond, extra) { if (cond) { pass++; console.log('PASS — ' + name); } else { fail++; console.log('FAIL — ' + name + (extra ? ' (' + extra + ')' : '')); } }

(async () => {
  const fs = require('fs');
  const { JSDOM } = require('/home/hatch/workspace/.tools/jsdom-test/node_modules/jsdom');
  const html = fs.readFileSync('/home/hatch/workspace/smm-v13-work/index.html', 'utf8');
  const dom = new JSDOM(html, {
    url: 'https://saad-jutt-smm-panel.vercel.app/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.confirm = () => true;
      window.alert = () => {};
      window.fetch = async (url, opts = {}) => {
        const b = JSON.parse((opts && opts.body) || '{}');
        if (b.action === 'avgTimes') {
          return { json: async () => ({ avgTimes: { '10029': '1 hour 48 minutes', '9679': '22 minutes' } }) };
        }
        return { json: async () => ({}) };
      };
      window.localStorage.setItem('smmOrders', JSON.stringify({
        'SM-6778': { id: 'SM-6778', service: 'TikTok Followers', serviceId: 'tt-fol', fsId: 10029, qty: 1000, total: 650, status: 'Pending', paid: false, link: 'https://www.tiktok.com/t/ZPNaJdxCk/', name: 'Saad jutt', phone: '03000851638' },
        'SM-9536': { id: 'SM-9536', service: 'TikTok Likes', serviceId: 'tt-like', fsId: 9679, qty: 1000, total: 250, status: 'Pending', paid: true, link: 'https://vt.tiktok.com/ZSsfsN6Tr/', name: 'Sajeel likes', phone: '03061601587' },
        'SM-1589': { id: 'SM-1589', service: 'TikTok Saves', serviceId: 'tt-save', fsId: 10362, qty: 100, total: 3, status: 'Completed', paid: true, providerOrderId: 3371587, link: 'https://www.tiktok.com/t/ZPNaRkAcx/', name: 'Sajeel Raza', phone: '03061601587' },
        'SM-VID1': { id: 'SM-VID1', service: 'TikTok Video Views — Non Drop, 20M/Day', serviceId: 'tt-9633', fsId: 9633, qty: 2000, total: 50, status: 'Completed', paid: false, providerOrderId: 3372882, link: 'https://www.tiktok.com/@banti.mayo/video/7714582410266037587?_t=ZS-abc&u_code=xyz', name: 'Saad jutt', phone: '03000851638' },
        'SM-TRICKY': { id: 'SM-TRICKY', service: 'TikTok Likes', serviceId: 'tt-like', fsId: 9679, qty: 100, total: 25, status: 'Pending', paid: false, link: 'https://example.com/v?a=1&b=2"onmouseover="x', name: 'Test', phone: '03001112233' },
        'SM-NOLINK': { id: 'SM-NOLINK', service: 'TikTok Likes', serviceId: 'tt-like', fsId: 9679, qty: 100, total: 25, status: 'Pending', paid: false, link: 'hello', name: 'Test', phone: '03001112233' }
      }));
    }
  });
  const d = dom.window.document;
  const w = dom.window;
  await new Promise(r => setTimeout(r, 300));

  t('page script loads without crash', !!d.getElementById('saadAdminList'));

  // v15.3 regression: Video kholo button abhi bhi hai
  t('videoBtn exposed on window', typeof w.videoBtn === 'function');
  const vb = w.videoBtn({ link: 'https://x.com/v' });
  t('videoBtn: anchor, target _blank, noopener, Video kholo text', vb.includes('target="_blank"') && vb.includes('rel="noopener"') && vb.includes('Video kholo') && vb.includes('href="https://x.com/v"'));

  // v15.4 helpers
  t('shortLink exposed on window', typeof w.shortLink === 'function');
  const longLink = 'https://www.tiktok.com/@banti.mayo/video/7714582410266037587?_t=ZS-abc&u_code=xyz';
  const short = w.shortLink({ link: longLink });
  t('shortLink: long link truncated to 44 + ellipsis', short.length === 45 && short.endsWith('…') && short.startsWith('https://www.tiktok.com/@banti.mayo/video/'), short);
  t('shortLink: short link unchanged', w.shortLink({ link: 'https://x.com/v' }) === 'https://x.com/v');
  t('shortLink: empty -> empty', w.shortLink({}) === '');
  t('statusPill: Completed pill', w.statusPill({ status: 'Completed' }).includes('stpill Completed') && w.statusPill({ status: 'Completed' }).includes('● Completed'));
  t('statusPill: In Progress -> InProgress class', w.statusPill({ status: 'In Progress' }).includes('stpill InProgress'));
  t('statusPill: empty -> empty', w.statusPill({}) === '');

  // Saad list
  w.loadSaadAdmin();
  const saadEl = d.getElementById('saadAdminList');
  const saadTxt = saadEl.textContent;
  t('saad list: giant URL tail NOT in visible text (truncated)', !saadTxt.includes('u_code=xyz'));
  t('saad list: truncated link shows ellipsis', saadTxt.includes('…'));
  const saadBtns = [...saadEl.querySelectorAll('a')].filter(a => a.textContent.includes('Video kholo'));
  const vid1 = saadBtns.find(a => (a.getAttribute('href') || '').includes('banti.mayo'));
  t('saad list: Video button still carries the FULL link', !!vid1 && vid1.getAttribute('href').includes('u_code=xyz'), vid1 ? vid1.getAttribute('href') : 'no anchor');
  t('saad list: status pill shown (Completed + Pending)', saadEl.innerHTML.includes('stpill Completed') && saadEl.innerHTML.includes('stpill Pending'));
  t('saad list: sent line keeps order number, no raw Status: text', saadEl.innerHTML.includes('Order #3372882') && !saadEl.innerHTML.includes('Status: Completed'));
  t('saad list: 5 Video kholo buttons still there', saadBtns.length === 5, 'got ' + saadBtns.length);

  // Master list
  w.loadAdmin();
  const adminEl = d.getElementById('adminList');
  t('master list: giant URL tail NOT in visible text', !adminEl.textContent.includes('u_code=xyz'));
  t('master list: Video kholo still present', [...adminEl.querySelectorAll('a')].some(a => a.textContent.includes('Video kholo')));

  // Track Order
  d.getElementById('trackId').value = 'SM-VID1';
  d.getElementById('trackPhone').value = '03000851638';
  w.trackOrder();
  const tr = d.getElementById('trackResult');
  const trBtn = tr.querySelector('a');
  t('trackOrder: link text truncated, button keeps full link', !tr.textContent.includes('u_code=xyz') && !!trBtn && (trBtn.getAttribute('href') || '').includes('u_code=xyz'));

  // CSS
  t('css: stpill rules present', html.includes('.stpill.Completed') && html.includes('.stpill.Pending') && html.includes('.stpill.InProgress'));
  t('css: mobile stacking for order cards', html.includes('.ord .row{flex-direction:column'));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('TEST CRASH:', e); process.exit(1); });
