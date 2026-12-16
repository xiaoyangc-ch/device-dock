export const LAN_SCAN_MAX_HOSTS = 1024

export function ipv4ToNum(ip: string): number {
  const parts = ip.trim().split('.')
  if (parts.length !== 4) throw new Error(`无效的 IPv4 地址：${ip}`)
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) throw new Error(`无效的 IPv4 地址：${ip}`)
    const n = Number(part)
    if (n < 0 || n > 255) throw new Error(`无效的 IPv4 地址：${ip}`)
    value = (value << 8) + n
  }
  return value >>> 0
}

export function numToIpv4(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')
}

export function prefixFromNetmask(netmask: string): number {
  const mask = ipv4ToNum(netmask)
  let prefix = 0
  for (let bit = 31; bit >= 0; bit--) {
    if ((mask & (1 << bit)) === 0) break
    prefix++
  }
  const expected = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  if (mask !== expected) throw new Error(`无效的子网掩码：${netmask}`)
  return prefix
}

export function interfaceCidr(ip: string, netmask: string): string {
  return `${ip}/${prefixFromNetmask(netmask)}`
}

export function subnetHosts(ip: string, netmask: string): string[] {
  const ipNum = ipv4ToNum(ip)
  const maskNum = ipv4ToNum(netmask)
  const network = (ipNum & maskNum) >>> 0
  const broadcast = (network | (~maskNum >>> 0)) >>> 0

  let start = network + 1
  let end = broadcast - 1
  if (end < start) return []

  // 大网段只扫本机所在 /24，避免几万个探测把办公网打满
  if (end - start + 1 > LAN_SCAN_MAX_HOSTS) {
    const base = (ipNum & 0xffffff00) >>> 0
    start = base + 1
    end = base + 254
  }

  const hosts: string[] = []
  for (let n = start; n <= end; n++) {
    const host = numToIpv4(n)
    if (host === ip || host.endsWith('.0') || host.endsWith('.255')) continue
    hosts.push(host)
  }
  return hosts
}

export function cidrHosts(cidr: string): string[] {
  const [rawIp, rawPrefix, extra] = cidr.trim().split('/')
  if (!rawIp || rawPrefix === undefined || extra !== undefined) {
    throw new Error(`无效的网段：${cidr}`)
  }
  const ip = ipv4ToNum(rawIp)
  if (!/^\d{1,2}$/.test(rawPrefix)) throw new Error(`无效的网段：${cidr}`)
  const prefix = Number(rawPrefix)
  if (prefix < 0 || prefix > 32) throw new Error(`无效的网段：${cidr}`)

  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  const network = (ip & mask) >>> 0
  const broadcast = (network | (~mask >>> 0)) >>> 0
  const start = prefix >= 31 ? network : network + 1
  const end = prefix >= 31 ? broadcast : broadcast - 1
  if (end < start) return []
  if (end - start + 1 > LAN_SCAN_MAX_HOSTS) {
    throw new Error(`自定义网段最多 ${LAN_SCAN_MAX_HOSTS} 个地址：${cidr}`)
  }

  const hosts: string[] = []
  for (let n = start; n <= end; n++) hosts.push(numToIpv4(n))
  return hosts
}

export function parseLanTargets(input: string): {
  hosts: string[]
  networks: string[]
} {
  const seen = new Set<string>()
  const seenNetworks = new Set<string>()
  const hosts: string[] = []
  const networks: string[] = []
  const targets = input.split(/[\s,;，；]+/).filter(Boolean)
  for (const target of targets) {
    const expanded = target.includes('/')
      ? cidrHosts(target)
      : [numToIpv4(ipv4ToNum(target))]
    for (const host of expanded) {
      if (seen.has(host)) continue
      seen.add(host)
      hosts.push(host)
    }
    if (!seenNetworks.has(target)) {
      seenNetworks.add(target)
      networks.push(target)
    }
  }
  return { hosts, networks }
}

export function parseAdbMdnsServices(output: string): string[] {
  const seen = new Set<string>()
  for (const line of String(output || '').split(/\r?\n/)) {
    const matched = line
      .trim()
      .match(
        /^.+\s+(_adb(?:-tls-connect)?\._tcp)\s+(\[[^\]]+\]|[^\s:]+):(\d+)$/,
      )
    if (!matched) continue
    seen.add(`${matched[2]}:${matched[3]}`)
  }
  return [...seen]
}

export function isScannableInterface(name: string): boolean {
  return !/^(lo|utun|gif|stf|awdl|llw|bridge|ap|nan)\d*$/i.test(name)
}
