import { test } from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { compareProperties, hammingDistance, strongestMatch } from '../lib/apify-sync/duplicates.ts'
import { perceptualHash } from '../lib/apify-sync/image-hash.ts'

const A = '0f0f0f0f0f0f0f0f'; const B = 'ff00ff00ff00ff00'; const C = '123456789abcdef0'
const base = { phone: '6865550101', price: 12500, zone: 'Nueva Esperanza', bedrooms: 2, text: 'Se renta departamento amueblado cerca de garita, dos recámaras, cocina equipada, estacionamiento y patio', photos: [A, B] }
const verdict = (over: Partial<typeof base> & Record<string, unknown>) => compareProperties(base, { ...base, ...over }).verdict

test('la misma propiedad republicada', () => {
  assert.equal(verdict({}), 'misma')
  assert.equal(verdict({ phone: '', text: 'otra descripción' }), 'misma', 'fotos y precio')
  assert.equal(verdict({ phone: '+52 1 686 555 0101', zone: 'Col. Nueva Esperanza', photos: [] }), 'misma', 'texto y teléfono')
})

test('un anunciante con varias propiedades no se duplica a sí mismo', () => {
  assert.equal(verdict({ price: 9000, zone: 'Centro', text: 'Casa de una planta', photos: [C] }), 'distinta')
  assert.equal(verdict({ text: '', photos: [C], zone: 'Centro' }), 'distinta', 'mismo teléfono y precio, otra zona')
  assert.equal(verdict({ zone: 'Villafontana', price: 9000, photos: [C] }), 'distinta', 'plantilla de inmobiliaria en otra zona')
  assert.equal(compareProperties({ phone: '6865550101', price: 9000, zone: 'Portales 3' }, { phone: '6865550101', price: 9000, zone: 'Portales 5' }).verdict, 'distinta')
  assert.equal(verdict({ bedrooms: 3, text: '', photos: [] }), 'distinta')
})

test('ante la duda decide una persona', () => {
  assert.equal(verdict({ text: 'Se renta', photos: [C] }), 'posible', 'teléfono, precio y zona, sin prueba visual')
  assert.equal(verdict({ zone: 'Garita', photos: [] }), 'posible', 'misma descripción y teléfono, la colonia escrita distinto')
  assert.equal(verdict({ phone: '6865550199', photos: [], text: 'Se renta departamento amueblado cerca de garita, dos recámaras, cocina equipada, incluye agua, sin mascotas' }), 'posible', 'otro teléfono, descripción parecida')
  assert.equal(verdict({ price: 11000, text: '' }), 'posible', 'mismas fotos con otro precio')
  assert.equal(verdict({ photos: [A, C], text: '', phone: '' }), 'posible', 'una sola foto: puede ser un logotipo')
  assert.equal(verdict({ zone: 'Centro', text: '', photos: [A, C] }), 'distinta', 'el logotipo en dos propiedades')
})

test('datos ausentes nunca cuentan como coincidencia', () => {
  assert.equal(compareProperties({}, {}).verdict, 'distinta')
  assert.equal(compareProperties({ zone: 'Mexicali', phone: '6865550101', price: 9000 }, { zone: 'Mexicali', phone: '6865550101', price: 9000 }).verdict, 'distinta', '"Mexicali" no es una zona')
  assert.equal(strongestMatch({ ...base, photos: [] }, [{ ...base, text: '', photos: [] }, { ...base, photos: [] }])?.verdict, 'misma')
})

test('la huella visual resiste recompresión y tamaño, y distingue fotos', async () => {
  const scene = (seed: number) => {
    const px = Buffer.alloc(64 * 48 * 3)
    for (let i = 0; i < 64 * 48; i++) { const v = 127 + 120 * Math.sin(((i % 64) * seed) / 9) * Math.cos((Math.floor(i / 64) * seed) / 7); px.fill(Math.max(0, Math.min(255, v)), i * 3, i * 3 + 3) }
    return sharp(px, { raw: { width: 64, height: 48, channels: 3 } }).resize(640, 480)
  }
  const original = await perceptualHash(await scene(1).png().toBuffer()) as string
  const copy = await perceptualHash(await scene(1).resize(300, 225).jpeg({ quality: 40 }).toBuffer()) as string
  const other = await perceptualHash(await scene(3).png().toBuffer()) as string
  assert.ok(hammingDistance(original, copy) <= 5)
  assert.ok(hammingDistance(original, other) > 12)
  assert.equal(await perceptualHash(await sharp({ create: { width: 50, height: 50, channels: 3, background: '#fff' } }).png().toBuffer()), null, 'un fondo liso no identifica nada')
  assert.equal(await perceptualHash(Buffer.from('no es una imagen')), null)
})
