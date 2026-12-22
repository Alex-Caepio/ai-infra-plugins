// Minimal reader for the OTLP/HTTP trace message. Unknown fields are skipped;
// only span identities, timing, resource attributes and status are decoded.
// Field numbers follow opentelemetry-proto trace/v1 and common/v1.
function* protobufFields(buffer) {
  let offset = 0
  let count = 0
  function varint() {
    let value = 0n
    for (let i = 0; i < 10; i++) {
      if (offset >= buffer.length) throw new Error('Truncated OTLP varint')
      const byte = buffer[offset++]
      if (i === 9 && byte > 1) throw new Error('Invalid OTLP varint')
      value |= BigInt(byte & 127) << BigInt(i * 7)
      if (!(byte & 128)) return value
    }
    throw new Error('Invalid OTLP varint')
  }
  function bytes(length) {
    if (!Number.isSafeInteger(length) || length < 0 || length > buffer.length - offset) throw new Error('Truncated OTLP field')
    const result = buffer.subarray(offset, offset + length)
    offset += length
    return result
  }
  while (offset < buffer.length) {
    if (++count > 30000) throw new Error('Too many OTLP fields')
    const tag = varint(), number = Number(tag >> 3n), wire = Number(tag & 7n)
    if (number < 1 || number > 0x1fffffff) throw new Error('Invalid OTLP field number')
    let value
    if (wire === 0) value = varint()
    else if (wire === 1) value = bytes(8)
    else if (wire === 2) value = bytes(Number(varint()))
    else if (wire === 5) value = bytes(4)
    else throw new Error('Unsupported OTLP wire type')
    yield { number, wire, value }
  }
}

function fields(buffer = Buffer.alloc(0)) {
  const grouped = Map.groupBy(protobufFields(buffer), field => field.number)
  return {
    all(number, wire = 2) { return (grouped.get(number) ?? []).filter(field => field.wire === wire).map(field => field.value) },
    get(number, wire = 2) { return (grouped.get(number) ?? []).findLast(field => field.wire === wire)?.value },
  }
}
const str = bytes => bytes?.toString('utf8')
const hex = bytes => bytes?.toString('hex')

function protoValue(value, depth = 0) {
  const f = fields(value)
  if (f.get(1)) return { stringValue: str(f.get(1)) }
  if (f.get(2, 0) !== undefined) return { boolValue: f.get(2, 0) !== 0n }
  if (f.get(3, 0) !== undefined) return { intValue: BigInt.asIntN(64, f.get(3, 0)).toString() }
  if (f.get(4, 1)) return { doubleValue: f.get(4, 1).readDoubleLE() }
  if (depth < 1 && f.get(5)) return { arrayValue: { values: fields(f.get(5)).all(1).slice(0, 16).map(item => protoValue(item, depth + 1)) } }
  return {}
}
function protoAttrs(values) {
  return values.slice(0, 256).map(value => {
    const f = fields(value)
    return { key: str(f.get(1)), value: protoValue(f.get(2)) }
  })
}
function protoSpan(buffer) {
  const f = fields(buffer)
  const timestamp = number => f.get(number, 1)?.readBigUInt64LE().toString()
  return {
    traceId: hex(f.get(1)), spanId: hex(f.get(2)), parentSpanId: hex(f.get(4)),
    name: str(f.get(5)), kind: Number(f.get(6, 0) ?? 0n),
    startTimeUnixNano: timestamp(7), endTimeUnixNano: timestamp(8),
    attributes: protoAttrs(f.all(9)), status: { code: Number(fields(f.get(15)).get(3, 0) ?? 0n) },
  }
}
export function decodeOtlpProtobuf(buffer) {
  return {
    resourceSpans: fields(buffer).all(1).map(resourceSpan => {
      const resource = fields(resourceSpan)
      return {
        resource: { attributes: protoAttrs(fields(resource.get(1)).all(1)) },
        scopeSpans: resource.all(2).map(scopeSpan => ({ spans: fields(scopeSpan).all(2).map(protoSpan) })),
      }
    }),
  }
}

function varint(value) {
  const bytes = []
  for (let v = BigInt(value); ; v >>= 7n) {
    bytes.push(Number(v & 127n) | (v > 127n ? 128 : 0))
    if (v <= 127n) return Buffer.from(bytes)
  }
}
function message(tag, value) { return Buffer.concat([varint(tag * 8 + 2), varint(value.length), value]) }
export function protobufTraceResponse(rejected) {
  if (!rejected) return Buffer.alloc(0)
  const partial = Buffer.concat([Buffer.from([8]), varint(rejected), message(2, Buffer.from('Invalid or over-limit spans'))])
  return message(1, partial)
}
