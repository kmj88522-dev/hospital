const BASE = "https://apis.data.go.kr/B552657/ErmctInfoInqireService";
const REGIONS = ["광주광역시", "전라남도"];
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const CACHE_SECONDS = 60;

const ALLOWED_ORIGINS = [
  "https://kmj88522-dev.github.io",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
];

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function decodeEntities(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

function readTag(xml, tag) {
  const m = xml.match(new RegExp("<" + tag + ">([\\s\\S]*?)</" + tag + ">"));
  return m ? decodeEntities(m[1]) : null;
}

function parseItems(xml) {
  const items = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  let block;
  while ((block = itemRe.exec(xml)) !== null) {
    const obj = {};
    const tagRe = /<([A-Za-z0-9_]+)>([\s\S]*?)<\/\1>/g;
    let t;
    while ((t = tagRe.exec(block[1])) !== null) {
      const v = decodeEntities(t[2]);
      if (v !== "") obj[t[1]] = v;
    }
    items.push(obj);
  }
  return items;
}

function checkError(xml) {
  const authMsg = readTag(xml, "returnAuthMsg") || readTag(xml, "errMsg");
  if (authMsg) return authMsg;
  const code = readTag(xml, "resultCode");
  if (code === "03" || code === "3") return "EMPTY";
  if (code !== null && code !== "00") {
    return (readTag(xml, "resultMsg") || "알 수 없는 오류") + " (" + code + ")";
  }
  if (code === null) return "예상치 못한 응답 형식";
  return null;
}

function keyParam(raw) {
  const k = String(raw || "").trim();
  return /%[0-9A-Fa-f]{2}/.test(k) ? k : encodeURIComponent(k);
}

async function fetchOp(key, op, params, errors, label) {
  const sk = keyParam(key);
  const collected = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const qs = Object.entries({ ...params, pageNo: page, numOfRows: PAGE_SIZE })
      .map(([k, v]) => k + "=" + encodeURIComponent(v))
      .join("&");
    const url = BASE + "/" + op + "?serviceKey=" + sk + "&" + qs;

    let xml;
    try {
      const res = await fetch(url, {
        headers: { "Accept": "application/xml, text/xml, */*", "User-Agent": "egen-relay/1.0" },
        cf: { cacheTtl: CACHE_SECONDS }
      });
      xml = await res.text();
      if (!res.ok) {
        const detail =
          readTag(xml, "returnAuthMsg") ||
          readTag(xml, "resultMsg") ||
          readTag(xml, "msg") ||
          xml.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 150) ||
          "응답 본문 없음";
        errors.push(label + ": HTTP " + res.status + " — " + detail);
        break;
      }
    } catch (e) {
      errors.push(label + ": " + e.message);
      break;
    }

    const err = checkError(xml);
    if (err === "EMPTY") break;
    if (err) {
      errors.push(label + ": " + err);
      break;
    }

    const items = parseItems(xml);
    collected.push(...items);

    const total = parseInt(readTag(xml, "totalCount") || "0", 10);
    if (collected.length >= total || items.length === 0) break;
  }
  return collected;
}

function tierOf(clsName) {
  const n = clsName || "";
  if (n.includes("권역")) return 1;
  if (n.includes("지역응급의료센터")) return 2;
  if (n.includes("지역응급의료기관")) return 3;
  return 4;
}

function toInt(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? null : n;
}

function ensure(map, hpid) {
  if (!map.has(hpid)) {
    map.set(hpid, {
      hpid,
      name: null,
      addr: null,
      tel: null,
      lat: null,
      lon: null,
      cls: null,
      tier: 4,
      beds: null,
      bedsAt: null,
      msgs: [],
      accept: null,
      acceptAt: null,
    });
  }
  return map.get(hpid);
}

async function build(key) {
  const errors = [];
  const tasks = [];

  for (const reg of REGIONS) {
    tasks.push(
      fetchOp(key, "getEgytListInfoInqire", { Q0: reg }, errors, reg + " 기관목록")
        .then((items) => ({ kind: "basic", items }))
    );
    tasks.push(
      fetchOp(key, "getEmrrmRltmUsefulSckbdInfoInqire", { STAGE1: reg }, errors, reg + " 실시간병상")
        .then((items) => ({ kind: "live", items }))
    );
    tasks.push(
      fetchOp(key, "getEmrrmSrsillDissMsgInqire", { Q0: reg }, errors, reg + " 수용곤란메시지")
        .then((items) => ({ kind: "msg", items }))
    );
    tasks.push(
      fetchOp(key, "getSrsillDissAceptncPosblInfoInqire", { STAGE1: reg }, errors, reg + " 중증수용가능")
        .then((items) => ({ kind: "accept", items }))
    );
  }

  const results = await Promise.all(tasks);
  const map = new Map();

  for (const { kind, items } of results) {
    if (kind !== "basic") continue;
    for (const it of items) {
      if (!it.hpid) continue;
      const h = ensure(map, it.hpid);
      h.name = it.dutyName || h.name;
      h.addr = it.dutyAddr || h.addr;
      h.tel = it.dutyTel3 || it.dutyTel1 || h.tel;
      h.cls = it.dutyEmclsName || h.cls;
      h.tier = tierOf(h.cls);
      const la = parseFloat(it.wgs84Lat);
      const lo = parseFloat(it.wgs84Lon);
      if (!Number.isNaN(la) && !Number.isNaN(lo)) {
        h.lat = la;
        h.lon = lo;
      }
    }
  }

  for (const { kind, items } of results) {
    if (kind !== "live") continue;
    for (const it of items) {
      if (!it.hpid) continue;
      const h = ensure(map, it.hpid);
      if (!h.name) h.name = it.dutyName || null;
      if (!h.tel) h.tel = it.dutyTel3 || null;
      h.beds = {
        er: toInt(it.hvec),
        icu: toInt(it.hvicc),
        or: toInt(it.hvoc),
        general: toInt(it.hvgc),
        ct: it.hvctayn || null,
        mri: it.hvmriayn || null,
        angio: it.hvangioayn || null,
        vent: it.hvventiayn || null,
        ambulance: it.hvamyn || null,
      };
      h.bedsAt = it.hvidate || null;
    }
  }

  for (const { kind, items } of results) {
    if (kind !== "msg") continue;
    for (const it of items) {
      if (!it.hpid || !it.symBlkMsg) continue;
      const h = ensure(map, it.hpid);
      if (!h.name) h.name = it.dutyName || null;
      h.msgs.push({
        dept: it.symTypCodMag || "응급실",
        text: it.symBlkMsg,
        from: it.symBlkSttDtm || null,
        to: it.symBlkEndDtm || null,
      });
    }
  }

  for (const { kind, items } of results) {
    if (kind !== "accept") continue;
    for (const it of items) {
      if (!it.hpid) continue;
      const h = ensure(map, it.hpid);
      if (!h.name) h.name = it.dutyName || null;
      const acc = {};
      for (let i = 1; i <= 28; i++) {
        const v = it["MKioskTy" + i] || it["mkioskty" + i];
        if (v) acc[i] = v;
      }
      if (Object.keys(acc).length) h.accept = acc;
      h.acceptAt = it.hvidate || h.acceptAt;
    }
  }

  const hospitals = [...map.values()].filter((h) => h.name && h.lat !== null);
  hospitals.sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name, "ko"));

  return {
    ok: errors.length === 0,
    fetchedAt: new Date().toISOString(),
    count: hospitals.length,
    errors,
    hospitals,
  };
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const cors = corsHeaders(origin);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    if (url.pathname !== "/hospitals") {
      return new Response("Not found", { status: 404, headers: cors });
    }

    const cache = caches.default;
    const cacheKey = new Request(url.origin + "/hospitals", request);
    const hit = await cache.match(cacheKey);
    if (hit) {
      const r = new Response(hit.body, hit);
      Object.entries(cors).forEach(([k, v]) => r.headers.set(k, v));
      r.headers.set("X-Cache", "HIT");
      return r;
    }

    if (!env.EGEN_KEY) {
      return new Response(
        JSON.stringify({ ok: false, errors: ["EGEN_KEY 시크릿이 설정되지 않았습니다"], hospitals: [] }),
        { status: 500, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } }
      );
    }

    const payload = await build(env.EGEN_KEY);
    const body = JSON.stringify(payload);

    const headers = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=" + CACHE_SECONDS,
    };

    if (payload.hospitals.length > 0) {
      ctx.waitUntil(cache.put(cacheKey, new Response(body, { headers })));
    }

    return new Response(body, { headers: { ...headers, ...cors, "X-Cache": "MISS" } });
  },
};
