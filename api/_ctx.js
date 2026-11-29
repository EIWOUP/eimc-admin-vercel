/* The admin behind the current request, carried through async calls so audit() and the activity
   log know who did something without every function passing it along. Also: what the request
   says about where it came from (IP, browser, and the place Vercel works out from the IP). */
import { AsyncLocalStorage } from 'node:async_hooks';

export const als = globalThis.__eimcAdminAls ||= new AsyncLocalStorage();
export const current = () => als.getStore() || null;

export function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = xf || req.socket?.remoteAddress || '';
  return /^[0-9a-f.:]+$/i.test(ip) ? ip.replace(/^::ffff:/, '') : null;
}

const header = (req, name) => {
  const v = req.headers[name];
  if (!v) return null;
  try { return decodeURIComponent(String(v)).slice(0, 80) || null; } catch { return String(v).slice(0, 80); }
};

/* { ip, ua, city, region, country } for this request */
export const origin = req => ({
  ip: clientIp(req),
  ua: String(req.headers['user-agent'] || '').slice(0, 400) || null,
  city: header(req, 'x-vercel-ip-city'),
  region: header(req, 'x-vercel-ip-country-region'),
  country: header(req, 'x-vercel-ip-country'),
});
