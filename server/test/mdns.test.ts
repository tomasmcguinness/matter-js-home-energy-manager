import { describe, expect, it } from 'vitest'
import { answerQuery, sameSubnet } from '../src/net/mdnsResponder.js'

const cfg = { hostname: 'home-energy-manager', instanceName: 'Home Energy Manager', httpPort: 8080 }
const iface = { ipv4: '192.168.1.54', ipv6: ['fe80::1'] }

describe('mDNS responder', () => {
  it('answers A/AAAA for <hostname>.local, case-insensitively', () => {
    const r = answerQuery([{ name: 'Home-Energy-Manager.local', type: 'A' }], cfg, iface)
    expect(r.answers).toEqual([{ name: 'home-energy-manager.local', type: 'A', ttl: 120, flush: true, data: '192.168.1.54' }])
    const r6 = answerQuery([{ name: 'home-energy-manager.local', type: 'AAAA' }], cfg, iface)
    expect(r6.answers.map(a => (a as { data: string }).data)).toEqual(['fe80::1'])
  })

  it('advertises the web UI as _http._tcp with SRV/TXT/A additionals', () => {
    const r = answerQuery([{ name: '_http._tcp.local', type: 'PTR' }], cfg, iface)
    expect(r.answers[0]).toMatchObject({ type: 'PTR', data: 'Home Energy Manager._http._tcp.local' })
    expect(r.additionals.map(a => a.type)).toEqual(['SRV', 'TXT', 'A', 'AAAA'])
    expect(r.additionals[0]).toMatchObject({ data: { port: 8080, target: 'home-energy-manager.local' } })
  })

  it('ignores names that are not ours', () => {
    expect(answerQuery([{ name: 'other.local', type: 'A' }], cfg, iface).answers).toEqual([])
  })

  it('matches queriers by subnet', () => {
    expect(sameSubnet('192.168.1.20', '192.168.1.54', '255.255.255.0')).toBe(true)
    expect(sameSubnet('172.30.144.5', '192.168.1.54', '255.255.255.0')).toBe(false)
    expect(sameSubnet('fe80::2', '192.168.1.54', '255.255.255.0')).toBe(false)
  })
})
