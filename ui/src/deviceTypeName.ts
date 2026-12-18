const DEVICE_TYPE_NAMES: Record<number, string> = {
  0x000e: 'Aggregator',
  0x0011: 'Power Source',
  0x0012: 'OTA Requestor',
  0x0013: 'Bridged Node',
  0x0015: 'Contact Sensor',
  0x0016: 'Root Node',
  0x0017: 'Solar Power',
  0x0073: 'Laundry Washer',
  0x0075: 'Dishwasher',
  0x0100: 'On/Off Light',
  0x0101: 'Dimmable Light',
  0x010a: 'On/Off Plug',
  0x0301: 'Thermostat',
  0x0302: 'Temperature Sensor',
  0x0306: 'Flow Sensor',
  0x0307: 'Humidity Sensor',
  0x0309: 'Heat Pump',
  0x050f: 'Water Heater',
  0x0510: 'Electrical Sensor',
  0x0512: 'Meter Reference Point',
  0x0513: 'Electrical Energy Tariff',
  0x0514: 'Electrical Meter',
}

const hex = (n: number, width: number) => `0x${n.toString(16).toUpperCase().padStart(width, '0')}`

export function deviceTypeName(id: number): string {
  const name = DEVICE_TYPE_NAMES[id]
  if (name) return name
  // A device type id is 32 bits: the vendor id in the upper 16, the type in the lower 16.
  // Standard types use vendor 0x0000; anything else is manufacturer-specific.
  const vendor = Math.floor(id / 0x10000)
  if (vendor !== 0) return `Vendor ${hex(vendor, 4)} · ${hex(id & 0xffff, 4)}`
  return hex(id, 4)
}
