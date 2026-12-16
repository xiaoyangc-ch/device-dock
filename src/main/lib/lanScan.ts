/**
 * 局域网 ADB 发现：
 * - 枚举物理网卡，自动跳过 VPN/隧道网卡；
 * - 并发探测 5555，再用 adb connect 确认；
 * - 同时读取 ADB mDNS，补上无线调试的随机端口；
 * - 支持选择网卡和自定义 IP/CIDR。
 */
import net from 'node:net'
import os from 'node:os'
import log from 'share/common/log'
import { ILanScanInterface, ILanScanOptions } from 'common/types'
import {
  interfaceCidr,
  isScannableInterface,
  parseAdbMdnsServices,
  parseLanTargets,
  subnetHosts,
} from 'common/lanScan'
import { spawnAdb } from './adb/base'

const logger = log('lanScan')

const ADB_PORT = 5555
const PROBE_TIMEOUT = 350
const CONCURRENCY = 128

export function listLanInterfaces(): ILanScanInterface[] {
  const result: ILanScanInterface[] = []
  const seen = new Set<string>()
  const nets = os.networkInterfaces()
  for (const name of Object.keys(nets)) {
    if (!isScannableInterface(name)) continue
    for (const ni of nets[name] || []) {
      if (ni.family !== 'IPv4' || ni.internal) continue
      if (ni.address.startsWith('127.') || ni.address.startsWith('169.254.')) {
        continue
      }
      const cidr = interfaceCidr(ni.address, ni.netmask)
      const key = `${name}:${cidr}`
      if (seen.has(key)) continue
      seen.add(key)
      result.push({
        name,
        address: ni.address,
        netmask: ni.netmask,
        cidr,
        hosts: subnetHosts(ni.address, ni.netmask).length,
      })
    }
  }
  return result
}

function localCandidates(selected?: string[]): {
  hosts: string[]
  interfaces: string[]
  networks: string[]
} {
  const all = listLanInterfaces()
  let use = all
  if (selected !== undefined) {
    const wanted = new Set(selected)
    use = all.filter((item) => wanted.has(item.name))
    // 保存的网卡名已不存在（换网/Dock）时，回到全部物理网卡
    if (!use.length && selected.length) use = all
  }

  const seen = new Set<string>()
  const hosts: string[] = []
  for (const item of use) {
    for (const host of subnetHosts(item.address, item.netmask)) {
      if (seen.has(host)) continue
      seen.add(host)
      hosts.push(host)
    }
  }
  return {
    hosts,
    interfaces: [...new Set(use.map((item) => item.name))],
    networks: [...new Set(use.map((item) => item.cidr))],
  }
}

function probe(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(PROBE_TIMEOUT)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

async function forEachLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<void>,
) {
  let next = 0
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      for (;;) {
        const index = next++
        if (index >= items.length) return
        await fn(items[index], index)
      }
    },
  )
  await Promise.all(workers)
}

async function discoverMdns(): Promise<string[]> {
  try {
    const result = await spawnAdb(['mdns', 'services'], 8000)
    if (result.code !== 0 || result.timedOut) return []
    return parseAdbMdnsServices(result.stdout)
  } catch (e) {
    logger.warn('adb mdns discovery failed', e)
    return []
  }
}

export type LanScanProgress = {
  phase: 'probe' | 'connect'
  done: number
  total: number
}

export async function scanLan(
  options: ILanScanOptions = {},
  onProgress?: (progress: LanScanProgress) => void,
): Promise<{
  scanned: number
  found: { id: string; connected: boolean }[]
  mdns: number
  interfaces: string[]
  networks: string[]
}> {
  const local = localCandidates(options.interfaces)
  const customHosts: string[] = []
  const customNetworks: string[] = []
  const seenHosts = new Set(local.hosts)
  for (const target of options.cidrs || []) {
    const parsed = parseLanTargets(target)
    customNetworks.push(...parsed.networks)
    for (const host of parsed.hosts) {
      if (seenHosts.has(host)) continue
      seenHosts.add(host)
      customHosts.push(host)
    }
  }

  const hosts = [...local.hosts, ...customHosts]
  const useMdns = options.mdns !== false
  const openHosts: string[] = []
  let probed = 0
  let lastProbeReport = 0

  const probePromise = forEachLimit(hosts, CONCURRENCY, async (host) => {
    if (await probe(host, ADB_PORT)) openHosts.push(host)
    probed++
    const now = Date.now()
    if (
      onProgress &&
      (now - lastProbeReport > 100 || probed === hosts.length)
    ) {
      lastProbeReport = now
      onProgress({ phase: 'probe', done: probed, total: hosts.length })
    }
  })
  const mdnsPromise = useMdns ? discoverMdns() : Promise.resolve([])
  await probePromise
  const mdnsEndpoints = await mdnsPromise

  const endpoints = new Set(openHosts.map((host) => `${host}:${ADB_PORT}`))
  const mdnsOnly: string[] = []
  for (const endpoint of mdnsEndpoints) {
    if (endpoints.has(endpoint)) continue
    endpoints.add(endpoint)
    mdnsOnly.push(endpoint)
  }
  const targets = [...endpoints].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  )
  const found: { id: string; connected: boolean }[] = new Array(targets.length)
  let connectedDone = 0
  let lastConnectReport = 0

  await forEachLimit(targets, 4, async (id, index) => {
    try {
      const result = await spawnAdb(['connect', id], 8000)
      const out = `${result.stdout || ''}\n${result.stderr || ''}`
      const connected =
        /connected/i.test(out) && !/cannot|failed|refused/i.test(out)
      found[index] = { id, connected }
    } catch (e: any) {
      logger.warn('adb connect failed', id, e && e.message)
      found[index] = { id, connected: false }
    }
    connectedDone++
    const now = Date.now()
    if (
      onProgress &&
      (now - lastConnectReport > 100 || connectedDone === targets.length)
    ) {
      lastConnectReport = now
      onProgress({
        phase: 'connect',
        done: connectedDone,
        total: targets.length,
      })
    }
  })

  return {
    scanned: hosts.length,
    found: found.filter(Boolean),
    mdns: mdnsOnly.length,
    interfaces: local.interfaces,
    networks: [...local.networks, ...customNetworks],
  }
}
