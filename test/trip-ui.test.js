const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const publicDir = path.join(__dirname, '..', 'public');
const helpers = fs.readFileSync(path.join(publicDir, 'trip-ui.js'), 'utf8');

test('public pages and admin messages render correct UTF-8 symbols', () => {
  for (const filename of ['index.html', 'upcoming-trips.html']) {
    const html = fs.readFileSync(path.join(publicDir, filename), 'utf8');

    assert.match(html, /<meta charset="UTF-8">/);
    assert.match(html, /content:"•"/);
    assert.match(html, /🗓️ Itinerary/);
    assert.doesNotMatch(html, /â(?:€|œ)|ðŸ|Ã‚|Â·|\uFFFD/);
  }

  const homepage = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  assert.match(homepage, /We’ll Handle the Rest/);
  assert.match(homepage, /textContent\.replace\('🗓️',''\)/);

  // Admin success-toast messages must use valid UTF-8 checkmarks.
  const admin = fs.readFileSync(path.join(publicDir, 'admin.html'), 'utf8');

  assert.match(admin, /Trip saved ✓/);
  assert.match(admin, /Saved as Draft ✓/);
  assert.match(admin, /Trip published ✓/);
  assert.match(admin, /Trip created & published ✓/);
});

test('admin traffic renderer shows consolidated categories and percentages', () => {
  const html = fs.readFileSync(path.join(publicDir, 'admin.html'), 'utf8');
  const start = html.indexOf('function renderGA4TrafficSources(sources) {');
  const end = html.indexOf('async function loadGA4Analytics(', start);
  assert.ok(start >= 0 && end > start);
  const container = { innerHTML: '' };
  const context = vm.createContext({
    document: { getElementById: id => id === 'ga4TrafficSources' ? container : null }
  });
  vm.runInContext(html.slice(start, end), context);
  context.renderGA4TrafficSources([
    { channel: 'Instagram', sessions: 1000 },
    { channel: 'youtube', sessions: 250 }
  ]);
  assert.equal((container.innerHTML.match(/class="ov-source-row"/g) || []).length, 9);
  for (const label of ['Direct', 'Google Search', 'Instagram', 'Facebook', 'LinkedIn', 'YouTube', 'WhatsApp', 'AI Assistant', 'Unassigned']) {
    assert.ok(container.innerHTML.includes(label));
  }
  assert.match(container.innerHTML, /Instagram[\s\S]*?<strong>1,000<\/strong>[\s\S]*?80\.00%[\s\S]*?width:80%;/);
  assert.match(container.innerHTML, /YouTube[\s\S]*?<strong>250<\/strong>[\s\S]*?20\.00%[\s\S]*?width:20%;/);
  assert.match(container.innerHTML, /Top source[\s\S]*?Instagram \(80\.00%\)/);
  context.renderGA4TrafficSources(null);
  assert.equal((container.innerHTML.match(/<strong>0<\/strong>/g) || []).length, 9);
  assert.doesNotMatch(container.innerHTML, /Top source/);
});

test('GA4 dashboard passes consolidated sources to the renderer', async () => {
  const html = fs.readFileSync(path.join(publicDir, 'admin.html'), 'utf8');
  const start = html.indexOf('async function loadGA4Analytics(');
  const end = html.indexOf('function setPeriod(', start);
  assert.ok(start >= 0 && end > start);
  const elements = Object.fromEntries(
    ['mv-total', 'mv-unique', 'mv-clicks', 'mv-ctr'].map(id => [
      id, { textContent: '', removeAttribute() {} }
    ])
  );
  const sources = [{ channel: 'Instagram', sessions: 3 }];
  let rendered;
  const context = vm.createContext({
    ga4RequestId: 0,
    document: { getElementById: id => elements[id] },
    fetch: async url => {
      assert.equal(url, '/api/analytics/ga4?days=7');
      return { ok: true, json: async () => ({
        pageViews: 10, users: 5, sessions: 6, engagementRate: 0.5,
        chart: [], trafficSources: sources
      }) };
    },
    formatMetric: String,
    initChart() {},
    renderGA4TrafficSources: data => { rendered = data; },
    console
  });
  vm.runInContext(html.slice(start, end), context);
  await context.loadGA4Analytics('7');
  assert.equal(rendered, sources);
});

test('homepage hero loads published media and respects motion preferences', async () => {
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const marker = html.indexOf("var v = document.getElementById('heroVideo');");
  const start = html.lastIndexOf('(function(){', marker);
  const end = html.indexOf('</script>', marker);
  assert.ok(marker >= 0 && start >= 0 && end > marker);

  async function load({ wide = true, reduced = false, fail = false, refusePlayback = false } = {}) {
    const listeners = {};
    const classes = new Set();
    const video = {
      classList: { add: value => classes.add(value), remove: value => classes.delete(value) },
      addEventListener: (name, callback) => { listeners[name] = callback; },
      load() { this.loads = (this.loads || 0) + 1; },
      play() { return refusePlayback ? Promise.reject(new Error('autoplay blocked')) : Promise.resolve(); },
      removeAttribute(name) { if (name === 'src') delete this.src; }
    };
    const background = { style: {} };
    const warnings = [];
    const context = vm.createContext({
      document: { getElementById: () => video, querySelector: () => background },
      window: { matchMedia: query => ({ matches: query.includes('min-width') ? wide : reduced }) },
      fetch: async (url, options) => {
        assert.equal(url, '/api/homepage-media/public');
        assert.equal(options.cache, 'no-store');
        if (fail) throw new Error('offline');
        return { ok: true, json: async () => ({ videoUrl: '/published.mp4', posterUrl: '/published.webp' }) };
      },
      console: { warn: (...args) => warnings.push(args) }
    });
    vm.runInContext(html.slice(start, end), context);
    await new Promise(resolve => setImmediate(resolve));
    return { video, background, listeners, classes, warnings };
  }

  const desktop = await load();
  assert.equal(desktop.video.src, '/published.mp4');
  assert.equal(desktop.video.poster, '/published.webp');
  assert.equal(desktop.background.style.backgroundImage, 'url("/published.webp")');
  desktop.listeners.playing();
  assert.ok(desktop.classes.has('hero-video-playing'));
  desktop.listeners.error();
  assert.equal(desktop.classes.has('hero-video-playing'), false);

  for (const options of [{ wide: false }, { reduced: true }]) {
    const result = await load(options);
    assert.equal(result.video.poster, '/published.webp');
    assert.equal(result.video.src, undefined);
    assert.equal(result.video.loads, undefined);
  }

  const fallback = await load({ fail: true });
  assert.equal(fallback.video.src, '/media/hero-varanasi.mp4');
  assert.equal(fallback.video.poster, '/media/optimized/hero-poster.webp');
  assert.equal(fallback.warnings.length, 1);

  const blocked = await load({ refusePlayback: true });
  assert.equal(blocked.video.src, undefined);
  assert.equal(blocked.video.loads, 2);
  assert.equal(blocked.video.poster, '/published.webp');
});

test('admin homepage media manager loads, uploads, publishes and handles errors', async () => {
  const html = fs.readFileSync(path.join(publicDir, 'admin.html'), 'utf8');
  const start = html.indexOf('/* ── HOMEPAGE MEDIA MANAGER ── */');
  const end = html.indexOf('</script>', start);
  assert.ok(start >= 0 && end > start);
  const nodes = {};
  for (const id of ['hmMediaStatus', 'hmVideoSlots', 'hmPosterSlots', 'hmPublishSelection', 'hmPublishBtn', 'hmPublishStatus']) {
    nodes[id] = { innerHTML: '', textContent: '', style: {} };
  }
  const assets = [
    { id: 'v1', type: 'hero', slot: 1, filename: '<video>.mp4', url: '/video.mp4', file_size: 100 },
    { id: 'p1', type: 'posters', slot: 1, filename: 'poster.webp', url: '/poster.webp', file_size: 200 }
  ];
  let active = { videoId: null, posterId: null };
  let failure = false;
  let unauthorized = false;
  let loginShown = false;
  const calls = [];
  const context = vm.createContext({
    document: { getElementById: id => nodes[id] },
    FormData: class { append() {} },
    confirm: () => true,
    showLogin: () => { loginShown = true; },
    console,
    fetch: async (url, options) => {
      calls.push({ url, options });
      if (unauthorized) return { status: 401, ok: false };
      if (failure && url === '/api/homepage-media') throw new Error('offline');
      let data;
      if (url === '/api/homepage-media') {
        data = { assets: [...assets], active: { ...active } };
      } else if (url === '/api/homepage-media/poster?slot=2') {
        const asset = { id: 'p2', type: 'posters', slot: 2, filename: 'new.webp', url: '/new.webp', file_size: 100 };
        assets.push(asset);
        data = { asset };
      } else if (url === '/api/homepage-media/publish') {
        active = JSON.parse(options.body);
        data = { ok: true };
      } else if (url === '/api/homepage-media/poster/1') {
        assets.splice(assets.findIndex(asset => asset.id === 'p1'), 1);
        data = { ok: true };
      } else {
        throw new Error('Unexpected request: ' + url);
      }
      return { status: 200, ok: true, json: async () => data };
    }
  });
  vm.runInContext(html.slice(start, end), context);
  await context.loadHomepageMedia();
  assert.match(nodes.hmVideoSlots.innerHTML, /&lt;video&gt;\.mp4/);
  assert.equal(nodes.hmPublishBtn.disabled, false);

  await context.uploadHomepageAsset('poster', 2, { name: 'new.png', type: 'image/png' });
  assert.match(nodes.hmPublishSelection.innerHTML, /new\.webp/);
  assert.match(nodes.hmMediaStatus.textContent, /Upload complete/);
  await context.publishHomepageMedia();
  const published = calls.find(call => call.url.endsWith('/publish'));
  assert.deepEqual(JSON.parse(published.options.body), { videoId: 'v1', posterId: 'p2' });
  assert.equal(nodes.hmPublishStatus.textContent, 'Published successfully.');
  assert.match(nodes.hmPosterSlots.innerHTML, /LIVE/);
  await context.deleteHomepageAsset('poster', 1);
  assert.match(nodes.hmMediaStatus.textContent, /Unused asset deleted/);

  failure = true;
  await context.uploadHomepageAsset('poster', 2, { name: 'another.png', type: 'image/png' });
  assert.equal(nodes.hmMediaStatus.textContent, 'offline');
  assert.equal(nodes.hmMediaStatus.style.color, '#dc2626');

  failure = false;
  unauthorized = true;
  await context.loadHomepageMedia();
  assert.equal(loginShown, true);
  assert.match(nodes.hmMediaStatus.textContent, /Session expired/);
});

test('trip prices and metadata handle common input values', () => {
  const context = vm.createContext({});
  vm.runInContext(helpers, context);
  for (const [value, expected] of [
    [6499, '\u20b96499'], ['\u20b96,499', '\u20b96,499'],
    [0, '\u20b90'], ['TBD', 'TBD'], [null, '']
  ]) {
    assert.equal(context.formatTripPrice(value), expected);
  }
  assert.equal(context.tripMeta({ location: 'Manali', duration: '6D', dates: [] }), 'Manali \u00b7 6D');
  assert.equal(context.tripMeta({ location: 'Manali', dates: ['27 Nov'] }), 'Manali \u00b7 Next: 27 Nov');
  assert.equal(context.escapeTripText(context.formatTripPrice('<img onerror=1>')), '\u20b9&lt;img onerror=1&gt;');
});

test('admin trip inventory clears instead of using local data when the API fails', async () => {
  const html = fs.readFileSync(path.join(publicDir, 'admin.html'), 'utf8');
  const start = html.indexOf('let _trips=[];');
  const end = html.indexOf('// Safe localStorage write', start);
  assert.ok(start >= 0 && end > start);
  let fails = false;
  const rendered = [];
  let bookingRenders = 0;
  const warnings = [];
  const context = vm.createContext({
    fetch: async () => {
      if (fails) throw new Error('offline');
      return { status: 200, ok: true, json: async () => [{ id: 'live' }] };
    },
    document: { getElementById: () => ({ classList: { contains: () => true } }) },
    renderTrips: () => rendered.push(context.getTrips().map(trip => trip.id).join(',')),
    renderBookings: () => { bookingRenders++; },
    console: { warn: (...args) => warnings.push(args) },
    localStorage: { getItem() { throw new Error('local trip fallback should not be read'); } }
  });
  vm.runInContext(html.slice(start, end), context);
  await context.loadTripsFromAPI();
  fails = true;
  await context.loadTripsFromAPI();
  assert.deepEqual(rendered, ['live', '']);
  assert.equal(bookingRenders, 2);
  assert.match(warnings[0][0], /Trips API unavailable/);
});

test('homepage trip actions use API trips and handle missing trips', async () => {
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /\bTRIPS_DEFAULT\b/);
  const section = (start, end) => {
    const from = html.indexOf(start);
    const to = html.indexOf(end, from);
    assert.ok(from >= 0 && to > from);
    return html.slice(from, to);
  };
  const nodes = {
    inqName: { value: 'Alex' },
    inqPhone: { value: '1234567890' },
    inqMsg: { style: {}, textContent: '' },
    inqBtn: { style: {}, textContent: 'Request quote', disabled: false }
  };
  let submitted;
  let opened;
  const context = vm.createContext({
    TRIPS: { live: { title: 'Manali', price: '6499' } },
    currentModalTripId: 'missing',
    document: {
      getElementById: id => nodes[id],
      querySelector: () => null
    },
    window: { open: url => { opened = url; } },
    postLead: async payload => { submitted = payload; return { ok: true }; },
    trackAnalytics() {},
    formatTripPrice: value => `₹${value}`,
    setTimeout() {}
  });
  vm.runInContext([
    section('function openTripModal(id)', 'async function postLead('),
    section('async function submitInquiry()', 'function closeModal()'),
    section('function openTripWhatsApp()', 'function buildPaxBlocks(')
  ].join('\n'), context);

  context.openTripModal('meghalaya');
  context.openBooking();
  context.openTripWhatsApp();
  assert.equal(opened, 'https://wa.me/918595919242');
  await context.submitInquiry();
  assert.match(nodes.inqMsg.textContent, /no longer available/);
  assert.equal(submitted, undefined);

  context.currentModalTripId = 'live';
  await context.submitInquiry();
  assert.equal(submitted.trip, 'Manali');
  assert.equal(submitted.tripId, 'live');
  context.openTripWhatsApp();
  assert.match(new URL(opened).searchParams.get('text'), /Manali/);
});

test('upcoming trip actions route to booking and WhatsApp for the selected trip', () => {
  const html = fs.readFileSync(path.join(publicDir, 'upcoming-trips.html'), 'utf8');
  const functions = html.slice(html.indexOf('function bookCurrentTrip(){'), html.indexOf('// ===== TRIP DATA ====='));
  let opened;
  const context = vm.createContext({
    currentModalTripId: 'trip 1',
    TRIPS: { 'trip 1': { title: 'Manali', location: 'Manali', dates: ['27 Nov'], price: '6499' } },
    URLSearchParams,
    trackAnalytics() {},
    window: { location: {}, open(...args) { opened = args; } }
  });
  vm.runInContext(helpers + '\n' + functions, context);
  context.bookCurrentTrip();
  assert.equal(context.window.location.href, '/index.html?trip=trip+1&book=1');
  context.openTripWhatsApp();
  const url = new URL(opened[0]);
  assert.equal(url.origin + url.pathname, 'https://wa.me/918595919242');
  assert.match(url.searchParams.get('text'), /Manali/);
  assert.match(url.searchParams.get('text'), /\u20b96499/);
});

test('destination separators are saved cleanly and old mojibake is normalized', () => {
  const admin = fs.readFileSync(path.join(publicDir, 'admin.html'), 'utf8');
  const index = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const upcoming = fs.readFileSync(path.join(publicDir, 'upcoming-trips.html'), 'utf8');

  assert.equal(admin.includes("destTags.join(' Â· ')"), false);
  assert.equal((admin.match(/destTags\.join\(' · '\)/g) || []).length, 2);
  for (const html of [index, upcoming]) {
    assert.match(html, /destinations\.replace\(\/\\u00c2\\u00b7\/g, '·'\)/);
  }
});

test('hero destination uses only the first destination for filtering', () => {
  const html = fs.readFileSync(path.join(publicDir, 'upcoming-trips.html'), 'utf8');

  const start = html.indexOf('function getHeroDestination(trip)');
  const end = html.indexOf('function selectPlace(', start);

  assert.ok(start >= 0 && end > start, 'hero destination helper should exist');

  const context = vm.createContext({});
  vm.runInContext(html.slice(start, end), context);

  assert.equal(
    context.getHeroDestination({
      location: 'Manali',
      subLocation: 'Manali · Kasol · Tosh'
    }),
    'Manali'
  );

  assert.equal(
    context.getHeroDestination({
      location: 'Manali',
      destinations: ['Manali', 'Kasol', 'Tosh']
    }),
    'Manali'
  );

  assert.equal(
    context.getHeroDestination({
      location: 'Manali · Kasol · Tosh'
    }),
    'Manali'
  );

  assert.equal(
    context.getHeroDestination({
      location: 'Manali, Solang Valley, Sissu, Kullu, Kasol',
      subLocation: 'Manali, Solang Valley, Sissu, Kullu, Kasol'
    }),
    'Manali'
  );

  assert.equal(
    context.getHeroDestination({
      location: 'Goa, Chapora Fort, Parra Road, Anjuna Beach'
    }),
    'Goa'
  );

  assert.equal(
    context.getHeroDestination({
      location: 'Kasol',
      subLocation: 'Kasol · Tosh'
    }),
    'Kasol'
  );

  assert.match(html, /const name = getHeroDestination\(t\)/);
  assert.match(html, /data-place="\$\{escapeTripText\(getHeroDestination\(t\)\)\}"/);
});

test('homepage testimonials use only API reviews and never fall back to defaults', async () => {
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');

  assert.doesNotMatch(html, /var DEFAULTS\s*=/);
  assert.doesNotMatch(html, /Priya S\.|Rahul M\.|Ananya K\.|Siddharth V\.|Nisha T\./);

  const fetchIndex = html.indexOf("fetch('/api/reviews/public'");
  const start = html.lastIndexOf('(function(){', fetchIndex);
  const end = html.indexOf('</script>', start);
  assert.ok(fetchIndex >= 0 && start >= 0 && end > start);

  const script = html.slice(start, end);

  async function render(fetch) {
    const track = { innerHTML: '', style: {}, offsetHeight: 1 };
    const warnings = [];
    const context = vm.createContext({
      document: { getElementById: () => track },
      fetch,
      console: { warn: (...args) => warnings.push(args) }
    });
    vm.runInContext(script, context);
    await new Promise(resolve => setImmediate(resolve));
    return { track, warnings };
  }

  const success = await render(async () => ({
    ok: true,
    json: async () => [{
      name: '<img>',
      trip: 'A & B',
      quote: '<script>bad</script>',
      stars: 4
    }]
  }));

  assert.equal((success.track.innerHTML.match(/class="t-card"/g) || []).length, 2);
  assert.match(success.track.innerHTML, /&lt;img&gt;/);
  assert.match(success.track.innerHTML, /A &amp; B/);
  assert.match(success.track.innerHTML, /&lt;script&gt;bad&lt;\/script&gt;/);
  assert.doesNotMatch(success.track.innerHTML, /<script>bad<\/script>/);

  const empty = await render(async () => ({ ok: true, json: async () => [] }));
  assert.equal(empty.track.innerHTML, '');

  const failure = await render(async () => {
    throw new Error('offline');
  });

  assert.equal((failure.track.innerHTML.match(/class="t-card"/g) || []).length, 0);
  assert.equal(failure.warnings.length, 1);
});

for (const page of ['index.html']) {
  test(`${page} submits reviews through the API and reports failures`, async () => {
    const html = fs.readFileSync(path.join(publicDir, page), 'utf8');
    const start = html.indexOf('async function submitPublicReview(e){');
    const end = html.indexOf('</script>', start);
    assert.ok(start >= 0 && end > start);
    const values = {
      pubRvName: { value: ' Traveller ' },
      pubRvEmail: { value: ' traveller@example.com ' },
      pubRvTrip: { value: ' ' },
      pubRvQuote: { value: ' Great trip ' },
      pubRvStars: { value: '4' },
      rvPubWrap: { innerHTML: '' }
    };
    const button = { disabled: false, textContent: 'Submit Review →' };
    let response = { ok: true };
    let sent;
    let message;
    const context = vm.createContext({
      document: { getElementById: id => values[id] },
      fetch: async (url, options) => { sent = { url, options }; return response; },
      setTimeout() {},
      alert: value => { message = value; },
      console
    });
    vm.runInContext(html.slice(start, end), context);
    const event = { preventDefault() {}, currentTarget: { querySelector: () => button } };
    await context.submitPublicReview(event);
    assert.equal(sent.url, '/api/reviews');
    assert.deepEqual(JSON.parse(sent.options.body), {
      name: 'Traveller', email: 'traveller@example.com', trip: 'Viaara trip',
      quote: 'Great trip', stars: 4
    });
    assert.match(values.rvPubWrap.innerHTML, /Thank you!/);
    assert.equal(button.disabled, true);

    button.disabled = false;
    values.rvPubWrap.innerHTML = '';
    response = { ok: false, json: async () => ({ error: 'Invalid email address' }) };
    await context.submitPublicReview(event);
    assert.equal(message, 'Invalid email address');
    assert.equal(button.disabled, false);
    assert.equal(values.rvPubWrap.innerHTML, '');
  });
}

test('upcoming trips does not contain the review feature', () => {
  const html = fs.readFileSync(path.join(publicDir, 'upcoming-trips.html'), 'utf8');
  assert.doesNotMatch(html, /rvPubOverlay|rv-pub-modal|rv-fab|submitPublicReview|closeRvPub|setStars/);
});

test('admin reviews use the API and escape review content', async () => {
  const html = fs.readFileSync(path.join(publicDir, 'admin.html'), 'utf8');
  const start = html.indexOf('/* -- REVIEWS -- */');
  const end = html.indexOf('/* -- BOOKINGS BADGE -- */', start);
  assert.ok(start >= 0 && end > start);
  assert.match(html, /page==='reviews'\)loadReviews\(\)/);
  const nodes = {
    reviewsTableWrap: { innerHTML: '' },
    rvId: { value: '' },
    rvName: { value: 'New Traveller' },
    rvEmail: { value: '' },
    rvTrip: { value: '' },
    rvQuote: { value: 'Great trip' },
    rvStars: { value: '1' },
    rvStatus: { value: 'published' },
    reviewModal: { style: {} }
  };
  const button = { disabled: false };
  const badge = { textContent: '', style: {} };
  const calls = [];
  const context = vm.createContext({
    document: {
      getElementById: id => nodes[id],
      querySelector: selector => selector === '#reviewModal .btn-primary' ? button : badge
    },
    fetch: async (url, opts) => {
      calls.push({ url, opts });
      return {
        ok: true,
        json: async () => opts.method === 'GET'
          ? [{ id: 7, name: '<img>', email: 'x@example.com', quote: '<script>bad</script>', stars: 1, status: 'pending' }]
          : { ok: true }
      };
    },
    showToast() {},
    showLogin() {},
    confirm: () => true,
    console
  });
  vm.runInContext(html.slice(start, end), context);
  await context.loadReviews();
  assert.match(nodes.reviewsTableWrap.innerHTML, /&lt;img&gt;/);
  assert.match(nodes.reviewsTableWrap.innerHTML, /&lt;script&gt;bad&lt;\/script&gt;/);
  assert.equal(badge.textContent, 1);

  await context.saveReview();
  const creation = calls.find(call => call.opts.method === 'POST');
  assert.equal(creation.url, '/api/reviews/admin');
  assert.equal(JSON.parse(creation.opts.body).status, 'published');
  assert.equal(JSON.parse(creation.opts.body).stars, 1);
  assert.equal(button.disabled, false);

  await context.updateReviewStatus(7, 'published');
  const update = calls.find(call => call.opts.method === 'PUT');
  assert.equal(update.url, '/api/reviews/7');
  assert.equal(JSON.parse(update.opts.body).status, 'published');
});
