import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

export function parseTrustProxy(config: string | undefined) {
  if (!config?.trim()) return;
  const networks = config.split(',').map((item) => {
    const [address, mask, extra] = item.trim().split('/');
    const family = isIP(address);
    if (!family || address.includes('%') || extra !== undefined || !/^\d{1,3}$/.test(mask ?? '')
      || Number(mask) < 1 || Number(mask) > (family === 4 ? 32 : 128)) throw new Error('TRUST_PROXY must be a list of trusted IP CIDRs.');
    const [network, bits] = ipaddr.parseCIDR(`${address}/${mask}`);
    return network instanceof ipaddr.IPv6 && network.isIPv4MappedAddress() && bits > 96
      ? [network.toIPv4Address(), bits - 96] as const : [network, bits] as const;
  });
  return (value: string) => {
    if (!isIP(value) || value.includes('%')) return false;
    const address = ipaddr.process(value);
    return networks.some(([network, bits]) => address instanceof ipaddr.IPv4 && network instanceof ipaddr.IPv4
      ? address.match(network, bits) : address instanceof ipaddr.IPv6 && network instanceof ipaddr.IPv6 && address.match(network, bits));
  };
}

export function clientIp(peer: string | undefined, forwarded: string | string[] | undefined, trust?: ReturnType<typeof parseTrustProxy>) {
  if (!peer) return 'unknown';
  if (!trust || !trust(peer) || !forwarded) return peer;
  const chain = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded).split(',');
  if (chain.length > 32) return peer;
  let address = peer;
  for (let index = chain.length - 1; index >= 0 && trust(address); index--) {
    const candidate = chain[index].trim();
    if (!isIP(candidate) || candidate.includes('%')) return peer;
    address = ipaddr.process(candidate).toString();
  }
  return address;
}
