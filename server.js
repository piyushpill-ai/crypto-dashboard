const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// Assets the dashboard compares, each against AUD. Every venue fetcher takes
// one of these and maps it to that venue's own symbol.
const ASSETS = ['BTC', 'ETH'];

// An unreachable host would otherwise hang until the OS connect timeout
// (a minute or more), stalling every quote waiting on it.
const FETCH_TIMEOUT_MS = 10_000;

function fetchJSON(url, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'User-Agent': 'crypto-dashboard/1.0', ...extraHeaders };
    https
      .get(url, { headers, timeout: FETCH_TIMEOUT_MS }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(new Error(`Bad JSON from ${url}: ${e.message}`));
          }
        });
      })
      .on('timeout', function () {
        this.destroy(new Error(`Timeout fetching ${url}`));
      })
      .on('error', reject);
  });
}

// CoinByte has no REST ticker; best bid/ask come only from its public
// WebSocket (endpoint and protocol confirmed by CoinByte support, Nov 2026).
// Frames are gzipped, the server pings and expects a matching pong, and the
// book fills in over the first frames — so keep the fullest.
const COINBYTE_COLLECT_MS = 1500;

function fetchCoinbyteOrderBook(asset) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('wss://www.coinbyte.com.au/-/s/hbcloud/ws');
    ws.binaryType = 'arraybuffer';
    let best = null; // fullest frame seen (by total level count)
    let sawOneSided = false; // a book arrived but with no bids or no asks
    let collectTimer = null;
    const finish = (result, err) => {
      clearTimeout(hardTimeout);
      clearTimeout(collectTimer);
      try {
        ws.close();
      } catch {}
      err ? reject(err) : resolve(result);
    };
    const hardTimeout = setTimeout(() => {
      if (best) return finish(best);
      finish(
        null,
        new Error(
          sawOneSided
            ? `CoinByte ${asset}/AUD book is one-sided (no bids or no asks)`
            : 'CoinByte WS timeout'
        )
      );
    }, 8000);
    ws.addEventListener('open', () => {
      ws.send(
        JSON.stringify({
          sub: `market.${asset.toLowerCase()}aud.depth.step0`,
          id: '1',
        })
      );
    });
    ws.addEventListener('message', (e) => {
      try {
        const msg = JSON.parse(
          typeof e.data === 'string'
            ? e.data
            : zlib.gunzipSync(Buffer.from(e.data)).toString()
        );
        if (msg.ping) {
          ws.send(JSON.stringify({ pong: msg.ping }));
          return;
        }
        const tick = msg.tick;
        if (tick && !(tick.bids?.length && tick.asks?.length)) sawOneSided = true;
        if (tick && tick.bids?.length && tick.asks?.length) {
          const levels = tick.bids.length + tick.asks.length;
          if (!best || levels > best.bids.length + best.asks.length) {
            best = { bids: tick.bids, asks: tick.asks };
          }
          if (!collectTimer) {
            collectTimer = setTimeout(() => finish(best), COINBYTE_COLLECT_MS);
          }
        }
      } catch {}
    });
    ws.addEventListener('error', () => {
      finish(null, new Error('CoinByte WS error'));
    });
  });
}

async function fetchCoinbyteOneShot(asset) {
  const { bids, asks } = await fetchCoinbyteOrderBook(asset);
  const bid = Math.max(...bids.map((b) => +b[0]));
  const ask = Math.min(...asks.map((a) => +a[0]));
  return { bid, ask, last: (bid + ask) / 2 };
}

// CoinByte sets taker fees per pair and runs promos on some (ETH/AUD was 0%
// in Nov 2026), and told us to read its published schedule rather than
// hard-code it.
async function fetchCoinbyteFeeBps(asset) {
  const r = await fetchJSON(
    'https://www.coinbyte.com.au/-/j/open/v1/exchange/setting/fees'
  );
  const f = (r.data || []).find(
    (x) => x.symbol === `${asset.toLowerCase()}aud`
  );
  if (!f) throw new Error(`CoinByte: no fee for ${asset}/AUD`);
  return +f.taker_fee * 10_000;
}

// Normalize a raw order book into sorted, cleaned [price, volume] ladders:
// bids high→low, asks low→high, capped to the top `cap` levels near the touch.
function normalizeDepth(bids, asks, cap = 200) {
  const clean = (rows) =>
    rows
      .map(([p, v]) => [+p, +v])
      .filter(([p, v]) => p > 0 && v > 0);
  return {
    bids: clean(bids)
      .sort((a, b) => b[0] - a[0])
      .slice(0, cap),
    asks: clean(asks)
      .sort((a, b) => a[0] - b[0])
      .slice(0, cap),
  };
}

// Kraken Pro and Kraken Instant Buy trade on the same AUD book; both rows
// share this top-of-book quote and differ only in the fee applied on top.
const KRAKEN_PAIRS = { BTC: 'XBTAUD', ETH: 'ETHAUD' };

async function fetchKrakenTicker(asset) {
  const r = await fetchJSON(
    `https://api.kraken.com/0/public/Ticker?pair=${KRAKEN_PAIRS[asset]}`
  );
  const k = r.result[Object.keys(r.result)[0]];
  return { bid: +k.b[0], ask: +k.a[0], last: +k.c[0] };
}

// ---- USD-routed global venues --------------------------------------------
// You can't buy BTC or ETH with AUD directly on these; the modelled journey
// is AUD -> USDC (swap) -> move USDC to the venue -> coin on its USD/USDC book.
// The AUD-per-USDC rate comes from CoinJar's real USDC/AUD book (cheapest AU
// swap). CONVERSION_SWAP_FEE_BPS is the ALL-IN conversion + routing cost — the
// ~0.10% swap fee PLUS withdrawing/transferring the USDC to the venue —
// modelled conservatively at ~0.5% for the order sizes tested.
const CONVERSION_SWAP_FEE_BPS = 50;

async function fetchAudPerUsdc() {
  const r = await fetchJSON(
    'https://data.exchange.coinjar.com/products/USDCAUD/ticker'
  );
  const ask = +r.ask; // AUD to buy 1 USDC
  return ask * (1 + CONVERSION_SWAP_FEE_BPS / 10_000);
}

// Wrap USD/USDC-quoted fetchers so they return AUD-converted values. rateFn
// supplies AUD-per-USDC (incl. swap fee); defaults to the CoinJar route.
function convertedQuote(usdFetch, rateFn = fetchAudPerUsdc) {
  return async (asset) => {
    const [q, rate] = await Promise.all([usdFetch(asset), rateFn()]);
    return { bid: q.bid * rate, ask: q.ask * rate, last: q.last * rate };
  };
}
function convertedDepth(usdDepth, rateFn = fetchAudPerUsdc) {
  return async (asset) => {
    const [d, rate] = await Promise.all([usdDepth(asset), rateFn()]);
    return normalizeDepth(
      d.bids.map(([p, v]) => [+p * rate, +v]),
      d.asks.map(([p, v]) => [+p * rate, +v])
    );
  };
}

// Fees are TAKER fees in basis points (1 bp = 0.01%), the same for every asset
// unless a venue sets liveFeeBps (read from the venue on each request).
// fetch/depthFetch take the asset ('BTC' | 'ETH'); {A} in a note is replaced
// with it.
// feeBakedIn = true means the quoted ask already includes the venue's markup,
// so we should NOT add taker fee on top — doing so would double-count.
// Values below reflect public rate cards; update as needed.
const IR_CODES = { BTC: 'Xbt', ETH: 'Eth' };

const exchanges = {
  coinspot: {
    label: 'CoinSpot Instant Buy',
    note: 'Retail one-click — 1% fee',
    takerFeeBps: 100,
    feeBakedIn: false,
    fetch: async (asset) => {
      const r = await fetchJSON(
        `https://www.coinspot.com.au/pubapi/v2/latest/${asset.toLowerCase()}`
      );
      const p = r.prices;
      return { bid: +p.bid, ask: +p.ask, last: +p.last };
    },
  },
  digitalsurge: {
    label: 'Digital Surge',
    note: 'Retail broker — spread baked into price, + 0.5% trading fee on top (standard tier)',
    takerFeeBps: 50,
    feeBakedIn: false,
    fetch: async (asset) => {
      const r = await fetchJSON(
        'https://digitalsurge.com.au/api/public/broker/ticker/'
      );
      const t = r[asset];
      // buy = what you pay (ask), sell = what you receive (bid); spread is already in these.
      return { bid: +t.sell, ask: +t.buy, last: +t.last };
    },
  },
  independentreserve: {
    label: 'Independent Reserve',
    note: 'Order book top',
    takerFeeBps: 50,
    feeBakedIn: false,
    fetch: async (asset) => {
      const r = await fetchJSON(
        `https://api.independentreserve.com/Public/GetMarketSummary?primaryCurrencyCode=${IR_CODES[asset]}&secondaryCurrencyCode=Aud`
      );
      return {
        bid: +r.CurrentHighestBidPrice,
        ask: +r.CurrentLowestOfferPrice,
        last: +r.LastPrice,
      };
    },
    depthFetch: async (asset) => {
      const r = await fetchJSON(
        `https://api.independentreserve.com/Public/GetOrderBook?primaryCurrencyCode=${IR_CODES[asset]}&secondaryCurrencyCode=Aud`
      );
      return normalizeDepth(
        r.BuyOrders.map((o) => [o.Price, o.Volume]),
        r.SellOrders.map((o) => [o.Price, o.Volume])
      );
    },
  },
  btcmarkets: {
    label: 'BTC Markets',
    note: 'Order book top',
    takerFeeBps: 85,
    feeBakedIn: false,
    fetch: async (asset) => {
      const r = await fetchJSON(
        `https://api.btcmarkets.net/v3/markets/${asset}-AUD/ticker`
      );
      return { bid: +r.bestBid, ask: +r.bestAsk, last: +r.lastPrice };
    },
    depthFetch: async (asset) => {
      const r = await fetchJSON(
        `https://api.btcmarkets.net/v3/markets/${asset}-AUD/orderbook?level=2`
      );
      return normalizeDepth(r.bids, r.asks);
    },
  },
  coinbyte: {
    label: 'CoinByte',
    note: 'Order book top (WebSocket) — live fee schedule',
    // Fallback if the fee schedule can't be read: the standard rate, not a
    // promo that may have ended.
    takerFeeBps: 10,
    liveFeeBps: fetchCoinbyteFeeBps,
    feeBakedIn: false,
    fetch: fetchCoinbyteOneShot,
    depthFetch: async (asset) => {
      const { bids, asks } = await fetchCoinbyteOrderBook(asset);
      return normalizeDepth(bids, asks);
    },
  },
  coinjar: {
    label: 'CoinJar Exchange',
    note: 'Order book top — 0.10% taker',
    takerFeeBps: 10,
    feeBakedIn: false,
    fetch: async (asset) => {
      const r = await fetchJSON(
        `https://data.exchange.coinjar.com/products/${asset}AUD/ticker`
      );
      return { bid: +r.bid, ask: +r.ask, last: +r.last };
    },
    depthFetch: async (asset) => {
      const r = await fetchJSON(
        `https://data.exchange.coinjar.com/products/${asset}AUD/book?level=2`
      );
      return normalizeDepth(r.bids, r.asks);
    },
  },
  kraken: {
    label: 'Kraken Pro',
    note: 'Order book top — 0.40% base taker',
    takerFeeBps: 40,
    feeBakedIn: false,
    fetch: fetchKrakenTicker,
    depthFetch: async (asset) => {
      const r = await fetchJSON(
        `https://api.kraken.com/0/public/Depth?pair=${KRAKEN_PAIRS[asset]}&count=100`
      );
      const k = r.result[Object.keys(r.result)[0]];
      return normalizeDepth(k.bids, k.asks);
    },
  },
  krakeninstant: {
    label: 'Kraken (Instant Buy)',
    note: 'Retail one-click — 1% fee on top (plus an unshown spread)',
    takerFeeBps: 100,
    feeBakedIn: false,
    // No order book of its own: uses the Pro book price + the Instant Buy fee.
    // Real Instant Buy also bakes in a spread we can't see, so this is a floor.
    fetch: fetchKrakenTicker,
  },
  okx: {
    label: 'OKX',
    note: 'Order book top — 0.70% taker (AU regular tier)',
    takerFeeBps: 70,
    feeBakedIn: false,
    fetch: async (asset) => {
      const r = await fetchJSON(
        `https://www.okx.com/api/v5/market/ticker?instId=${asset}-AUD`
      );
      const d = r.data[0];
      return { bid: +d.bidPx, ask: +d.askPx, last: +d.last };
    },
    depthFetch: async (asset) => {
      const r = await fetchJSON(
        `https://www.okx.com/api/v5/market/books?instId=${asset}-AUD&sz=100`
      );
      const d = r.data[0];
      return normalizeDepth(d.bids, d.asks);
    },
  },
  binance: {
    label: 'Binance',
    note: 'Global — {A}-USDC book',
    takerFeeBps: 10,
    feeBakedIn: false,
    conversion: true,
    fetch: convertedQuote(async (asset) => {
      const r = await fetchJSON(
        `https://data-api.binance.vision/api/v3/ticker/bookTicker?symbol=${asset}USDC`
      );
      const bid = +r.bidPrice,
        ask = +r.askPrice;
      return { bid, ask, last: (bid + ask) / 2 };
    }),
    depthFetch: convertedDepth(async (asset) => {
      const r = await fetchJSON(
        `https://data-api.binance.vision/api/v3/depth?symbol=${asset}USDC&limit=100`
      );
      return { bids: r.bids, asks: r.asks };
    }),
  },
  kucoin: {
    label: 'KuCoin',
    note: 'Global — {A}-USDC book',
    takerFeeBps: 10,
    feeBakedIn: false,
    conversion: true,
    fetch: convertedQuote(async (asset) => {
      const r = await fetchJSON(
        `https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=${asset}-USDC`
      );
      // KuCoin reports failures (region blocks, rate limits) as a code/msg
      // body with no data.
      if (!r.data) throw new Error(`KuCoin: ${r.msg || `code ${r.code}`}`);
      const d = r.data;
      return { bid: +d.bestBid, ask: +d.bestAsk, last: +d.price };
    }),
    depthFetch: convertedDepth(async (asset) => {
      const r = await fetchJSON(
        `https://api.kucoin.com/api/v1/market/orderbook/level2_100?symbol=${asset}-USDC`
      );
      if (!r.data) throw new Error(`KuCoin depth: ${r.msg || `code ${r.code}`}`);
      return { bids: r.data.bids, asks: r.data.asks };
    }),
  },
  gateio: {
    label: 'Gate.io',
    note: 'Global — {A}-USDC book',
    // 0.10% taker at VIP 0 per gate.com/en-au/fee (some older Gate pages
    // say 0.20%).
    takerFeeBps: 10,
    feeBakedIn: false,
    conversion: true,
    // Gate reports failures (bad pair, region blocks) as a label/message body.
    fetch: convertedQuote(async (asset) => {
      const r = await fetchJSON(
        `https://api.gateio.ws/api/v4/spot/tickers?currency_pair=${asset}_USDC`
      );
      if (!Array.isArray(r) || !r[0]) {
        throw new Error(`Gate.io: ${r.message || r.label || 'no ticker'}`);
      }
      const t = r[0];
      return { bid: +t.highest_bid, ask: +t.lowest_ask, last: +t.last };
    }),
    depthFetch: convertedDepth(async (asset) => {
      const r = await fetchJSON(
        `https://api.gateio.ws/api/v4/spot/order_book?currency_pair=${asset}_USDC&limit=100`
      );
      if (!r.asks) throw new Error(`Gate.io depth: ${r.message || r.label}`);
      return { bids: r.bids, asks: r.asks };
    }),
  },
  cryptocom: {
    label: 'Crypto.com',
    note: 'Global — {A}-USD book',
    takerFeeBps: 50,
    feeBakedIn: false,
    conversion: true,
    fetch: convertedQuote(async (asset) => {
      const r = await fetchJSON(
        `https://api.crypto.com/exchange/v1/public/get-book?instrument_name=${asset}_USD&depth=10`
      );
      const d = r.result.data[0];
      const bid = +d.bids[0][0],
        ask = +d.asks[0][0];
      return { bid, ask, last: (bid + ask) / 2 };
    }),
    depthFetch: convertedDepth(async (asset) => {
      const r = await fetchJSON(
        `https://api.crypto.com/exchange/v1/public/get-book?instrument_name=${asset}_USD&depth=50`
      );
      const d = r.result.data[0];
      return { bids: d.bids, asks: d.asks };
    }),
  },
  coinbase: {
    label: 'Coinbase',
    note: 'Global — {A}-USD book',
    takerFeeBps: 60,
    feeBakedIn: false,
    conversion: true,
    fetch: convertedQuote(async (asset) => {
      const r = await fetchJSON(
        `https://api.exchange.coinbase.com/products/${asset}-USD/ticker`
      );
      return { bid: +r.bid, ask: +r.ask, last: +r.price };
    }),
    depthFetch: convertedDepth(async (asset) => {
      const r = await fetchJSON(
        `https://api.exchange.coinbase.com/products/${asset}-USD/book?level=2`
      );
      return { bids: r.bids, asks: r.asks };
    }),
  },
  pepperstone: {
    label: 'Pepperstone Crypto',
    // Public OpenAPI (no key), documented at pcrypto.com/en-au/docs. Replaced
    // the old nodes.pepperstonecrypto.com WebSocket, retired in the Oct 2026
    // platform upgrade.
    note: 'Order book top',
    takerFeeBps: 10,
    feeBakedIn: false,
    fetch: async (asset) => {
      const r = await fetchJSON(
        `https://api.pcrypto.com/openapi/quote/v1/ticker/bookTicker?symbol=${asset}AUD`
      );
      if (!r.askPrice) throw new Error(`Pepperstone: ${r.msg || `no ${asset}AUD quote`}`);
      const bid = +r.bidPrice;
      const ask = +r.askPrice;
      return { bid, ask, last: (bid + ask) / 2 };
    },
    depthFetch: async (asset) => {
      const r = await fetchJSON(
        `https://api.pcrypto.com/openapi/quote/v1/depth?symbol=${asset}AUD&limit=200`
      );
      if (!r.asks) throw new Error(`Pepperstone depth: ${r.msg || 'no book'}`);
      return normalizeDepth(r.bids, r.asks);
    },
  },
  swyftx: {
    label: 'Swyftx (Standard)',
    note: 'Retail broker — spread in quote, + 0.6% trading fee on top (standard tier)',
    takerFeeBps: 60,
    feeBakedIn: false,
    fetch: async (asset) => {
      const r = await fetchJSON(
        `https://api.swyftx.com.au/markets/info/basic/${asset}/`
      );
      const t = Array.isArray(r) ? r[0] : r;
      return {
        bid: +t.sell,
        ask: +t.buy,
        last: (+t.sell + +t.buy) / 2,
      };
    },
  },
};

// Returns the exchange's promo if one is defined and still within its window.
function activePromo(ex) {
  if (!ex.promo) return null;
  return Date.now() <= Date.parse(ex.promo.untilIso) ? ex.promo : null;
}

// The fee actually charged right now — the promo rate while live, else standard.
function currentFeeBps(ex) {
  const p = activePromo(ex);
  return p ? p.feeBps : ex.takerFeeBps;
}

// The fee for this asset right now: the venue's live schedule where it
// publishes one, falling back to the static (promo-aware) rate if that read
// fails.
async function feeBpsFor(ex, asset) {
  if (ex.liveFeeBps) {
    try {
      const bps = await ex.liveFeeBps(asset);
      if (Number.isFinite(bps)) return bps;
    } catch {}
  }
  return currentFeeBps(ex);
}

function effectivePrice(ex, ask, feeBps) {
  return ex.feeBakedIn ? ask : ask * (1 + feeBps / 10_000);
}

async function runSample(id, asset = 'BTC') {
  const ex = exchanges[id];
  if (!ex) throw new Error(`unknown exchange: ${id}`);
  if (!ASSETS.includes(asset)) throw new Error(`unknown asset: ${asset}`);
  const [data, feeBps] = await Promise.all([
    ex.fetch(asset),
    feeBpsFor(ex, asset),
  ]);
  if (!Number.isFinite(data.bid) || !Number.isFinite(data.ask)) {
    throw new Error('no valid price (venue API may be geo-restricted or down)');
  }
  return {
    ...data,
    takerFeeBps: feeBps,
    feeBakedIn: ex.feeBakedIn,
    effectiveAsk: effectivePrice(ex, data.ask, feeBps),
  };
}

// Volume-weighted average ask price to fill `sizeAud` of AUD by walking the
// ask ladder; null if the provided levels can't fill it. Mirrors the frontend.
function walkBookAvg(asks, sizeAud) {
  let spent = 0,
    qty = 0;
  for (const [p, v] of asks) {
    const cost = p * v;
    if (spent + cost >= sizeAud) {
      qty += (sizeAud - spent) / p;
      spent = sizeAud;
      break;
    }
    spent += cost;
    qty += v;
  }
  return spent >= sizeAud - 0.5 ? sizeAud / qty : null;
}

// Effective (fee-inclusive) price to buy `sizeAud` worth: walk the book when
// depth is available, otherwise fall back to the top-of-book effective price.
// Returns null when the book is too thin to fill the size — falling back to
// top of book there would rank a venue as cheap for an order it can't fill.
function effectiveForSize(ex, quote, depthAsks, sizeAud) {
  if (ex.feeBakedIn) return quote.effectiveAsk; // spread-inclusive; size-agnostic
  if (depthAsks && depthAsks.length) {
    const avg = walkBookAvg(depthAsks, sizeAud);
    return avg ? avg * (1 + quote.takerFeeBps / 10_000) : null;
  }
  return quote.effectiveAsk;
}

// Exchange logo filenames, served from the /logos directory.
const LOGOS = {
  coinspot: 'coinspot.png',
  digitalsurge: 'digital surge.png',
  independentreserve: 'independent reserve.svg',
  btcmarkets: 'btc markets.png',
  coinbyte: 'coinbyte.png',
  coinjar: 'coinjar.png',
  kraken: 'kraken pro.png',
  krakeninstant: 'kraken.png',
  okx: 'okx.png',
  pepperstone: 'pepperstone.png',
  swyftx: 'swyftx.png',
  binance: 'binance.png',
  kucoin: 'kucoin.webp',
  gateio: 'gateio.png',
  cryptocom: 'crypto.com.png',
  coinbase: 'coinbase.png',
};

const LOGO_TYPES = {
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  if (pathname === '/' || pathname === '/index.html') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
    return;
  }

  if (pathname === '/log' || pathname === '/history' || pathname === '/log.html') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(fs.readFileSync(path.join(__dirname, 'public', 'log.html')));
    return;
  }

  // API routes take ?asset=BTC|ETH (default BTC).
  const asset = (url.searchParams.get('asset') || 'BTC').toUpperCase();
  if (pathname.startsWith('/api/') && !ASSETS.includes(asset)) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: `unknown asset: ${asset}` }));
    return;
  }

  if (pathname === '/api/exchanges') {
    const list = Object.entries(exchanges).map(([id, v]) => {
      // Only a promo that is currently live is exposed; takerFeeBps already
      // reflects it, so the UI always shows the fee actually charged now.
      const p = activePromo(v);
      return {
        id,
        label: v.label,
        note: v.note.replaceAll('{A}', asset),
        // Static rate; venues with a live fee schedule (liveFeeBps) report
        // the fee actually charged in each /api/spread response.
        takerFeeBps: currentFeeBps(v),
        feeBakedIn: v.feeBakedIn,
        orderBook: !!v.depthFetch,
        conversion: !!v.conversion,
        conversionNote: v.conversionNote || null,
        logo: LOGOS[id] || null,
        promo: p
          ? {
              label: p.label,
              note: p.note,
              untilIso: p.untilIso,
              feeBps: p.feeBps,
            }
          : null,
      };
    });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(list));
    return;
  }

  if (pathname === '/api/history') {
    const csvPath = path.join(__dirname, 'data', 'samples.csv');
    res.setHeader('Content-Type', 'application/json');
    if (!fs.existsSync(csvPath)) {
      res.end(JSON.stringify({ samples: [] }));
      return;
    }
    const rows = fs.readFileSync(csvPath, 'utf-8').trim().split('\n');
    const header = rows.shift().split(',');
    const samples = rows.map((line) => {
      const cols = line.split(',');
      const obj = {};
      header.forEach((h, i) => (obj[h] = cols[i]));
      return obj;
    });
    res.end(JSON.stringify({ samples }));
    return;
  }

  const dm = pathname.match(/^\/api\/depth\/([\w-]+)$/);
  if (dm) {
    const id = dm[1];
    const ex = exchanges[id];
    res.setHeader('Content-Type', 'application/json');
    if (!ex) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: `unknown exchange: ${id}` }));
      return;
    }
    if (!ex.depthFetch) {
      res.end(JSON.stringify({ orderBook: false }));
      return;
    }
    try {
      const d = await ex.depthFetch(asset);
      res.end(JSON.stringify({ orderBook: true, ...d, ts: Date.now() }));
    } catch (e) {
      res.statusCode = 502;
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  const m = pathname.match(/^\/api\/spread\/([\w-]+)$/);
  if (m) {
    res.setHeader('Content-Type', 'application/json');
    try {
      const data = await runSample(m[1], asset);
      res.end(JSON.stringify({ ...data, ts: Date.now() }));
    } catch (e) {
      res.statusCode = m[1] in exchanges ? 502 : 404;
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  const lm = pathname.match(/^\/logos\/(.+)$/);
  if (lm) {
    const file = decodeURIComponent(lm[1].split('?')[0]);
    if (file.includes('..') || file.includes('/')) {
      res.statusCode = 400;
      res.end();
      return;
    }
    try {
      const data = fs.readFileSync(path.join(__dirname, 'logos', file));
      const ext = path.extname(file).toLowerCase();
      res.setHeader('Content-Type', LOGO_TYPES[ext] || 'application/octet-stream');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.end(data);
    } catch {
      res.statusCode = 404;
      res.end();
    }
    return;
  }

  res.statusCode = 404;
  res.end();
});

module.exports = {
  ASSETS,
  exchanges,
  runSample,
  effectivePrice,
  walkBookAvg,
  effectiveForSize,
};

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  server.listen(PORT, () => {
    console.log(`Crypto dashboard running: http://localhost:${PORT}`);
  });
}
