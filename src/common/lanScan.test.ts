import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  cidrHosts,
  interfaceCidr,
  isScannableInterface,
  parseAdbMdnsServices,
  parseLanTargets,
  subnetHosts,
} from './lanScan'

test('局域网网段：/30 排除网络和广播地址', () => {
  assert.deepEqual(cidrHosts('192.168.1.8/30'), ['192.168.1.9', '192.168.1.10'])
})

test('局域网网段：/32 只扫描指定主机', () => {
  assert.deepEqual(cidrHosts('10.0.0.8/32'), ['10.0.0.8'])
})

test('局域网网段：自定义范围过大时明确拒绝', () => {
  assert.throws(() => cidrHosts('10.0.0.0/20'), /最多 1024/)
})

test('自定义目标支持 IP、CIDR 和重复去重', () => {
  const result = parseLanTargets('192.168.1.10, 192.168.1.8/30；192.168.1.10')
  assert.deepEqual(result.hosts, ['192.168.1.10', '192.168.1.9'])
  assert.deepEqual(result.networks, ['192.168.1.10', '192.168.1.8/30'])
})

test('/22 本机网段只排除网络、广播和本机地址', () => {
  const hosts = subnetHosts('66.66.0.42', '255.255.252.0')
  assert.equal(hosts.length, 1015)
  assert.equal(hosts.includes('66.66.0.42'), false)
})

test('接口 CIDR 与虚拟网卡过滤', () => {
  assert.equal(
    interfaceCidr('192.168.1.20', '255.255.255.0'),
    '192.168.1.20/24',
  )
  assert.equal(isScannableInterface('utun3'), false)
  assert.equal(isScannableInterface('awdl0'), false)
  assert.equal(isScannableInterface('en0'), true)
})

test('ADB mDNS：兼容普通和 TLS 随机端口', () => {
  const out = [
    'List of discovered mdns services',
    'adb-one _adb._tcp 192.168.1.20:5555',
    'adb-two _adb-tls-connect._tcp 192.168.1.21:42189',
    'printer _ipp._tcp 192.168.1.30:631',
    'adb-one _adb._tcp 192.168.1.20:5555',
  ].join('\n')
  assert.deepEqual(parseAdbMdnsServices(out), [
    '192.168.1.20:5555',
    '192.168.1.21:42189',
  ])
})
