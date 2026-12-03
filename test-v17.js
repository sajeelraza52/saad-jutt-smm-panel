#!/usr/bin/env node
// v17 test (v15.3): "Video kholo" button — Saad/Master order cards + Track Order.
// Har order jiska link http(s) hai, us par ek anchor: target _blank, href = order link (escaped).
// Run: node test-v17.js (from ~/workspace/smm-v13-work)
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
  t('videoBtn exposed on window', typeof w.videoBtn === 'function');
  const vb = w.videoBtn({ link: 'https://x.com/v' });
  t('videoBtn: anchor, target _blank, noopener, Video kholo text', vb.includes('target="_blank"') && vb.includes('rel="noopener"') && vb.includes('Video kholo') && vb.includes('href="https://x.com/v"'));
  t('videoBtn: non-http link -> empty', w.videoBtn({ link: 'hello' }) === '' && w.videoBtn({}) === '' && w.videoBtn({ link: 'ftp://x.com/v' }) === '');

  w.loadSaadAdmin();
  const saadBtns = [...d.querySelectorAll('#saadAdminList a')].filter(a => a.textContent.includes('Video kholo'));
  t('saad list: 5 Video kholo buttons (all http links, not the non-http one)', saadBtns.length === 5, 'got ' + saadBtns.length);
  t('saad list: every Video kholo opens in new tab', saadBtns.every(a => a.getAttribute('target') === '_blank' && a.getAttribute('rel') === 'noopener'));
  const tricky = saadBtns.find(a => (a.getAttribute('href') || '').includes('example.com'));
  t('saad list: tricky link href parses back exactly (escaping works)', !!tricky && tricky.getAttribute('href') === 'https://example.com/v?a=1&b=2"onmouseover="x', tricky ? tricky.getAttribute('href') : 'no anchor');
  t('saad list: no button for non-http link', !saadBtns.some(a => (a.getAttribute('href') || '') === 'hello'));
  const vid1 = saadBtns.find(a => (a.getAttribute('href') || '').includes('banti.mayo'));
  t('saad list: real TikTok URL with & keeps full query', !!vid1 && vid1.getAttribute('href').includes('u_code=xyz'), vid1 ? vid1.getAttribute('href') : 'no anchor');

  w.loadAdmin();
  const adminBtns = [...d.querySelectorAll('#adminList a')].filter(a => a.textContent.includes('Video kholo'));
  t('master list: 5 Video kholo buttons', adminBtns.length === 5, 'got ' + adminBtns.length);

  d.getElementById('trackId').value = 'SM-VID1';
  d.getElementById('trackPhone').value = '03000851638';
  w.trackOrder();
  const tr = d.getElementById('trackResult');
  const trBtn = tr.querySelector('a');
  t('trackOrder: shows Video kholo button with order link', !!trBtn && trBtn.textContent.includes('Video kholo') && (trBtn.getAttribute('href') || '').includes('banti.mayo'), tr.innerHTML.slice(0, 200));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('TEST CRASH:', e); process.exit(1); });
