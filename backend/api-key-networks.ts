import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

export function parseKeyNetworks(input: unknown) {
  if (!Array.isArray(input) || input.length > 20) return;
  const networks = new Set<string>();
  for (const entry of input) {
    if (typeof entry !== 'string' || entry.length > 49) return;
    const [address, mask, extra] = entry.trim().split('/');
    const family = isIP(address);
    if (!family || address.includes('%') || extra !== undefined || !/^(?:0|[1-9]\d{0,2})$/.test(mask ?? '')
      || Number(mask) < 1 || Number(mask) > (family === 4 ? 32 : 128)) return;
    const cidr = address + '/' + mask;
    if (family === 6 && ipaddr.IPv6.parse(address).isIPv4MappedAddress()) return;
    const network = family === 4 ? ipaddr.IPv4.networkAddressFromCIDR(cidr) : ipaddr.IPv6.networkAddressFromCIDR(cidr);
    networks.add(network.toString() + '/' + mask);
  }
  return [...networks].sort();
}

export function normalizeKeyIp(value: string) {
  if (!isIP(value) || value.includes('%')) return null;
  return ipaddr.process(value).toString();
}
