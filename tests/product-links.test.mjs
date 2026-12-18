import assert from 'node:assert/strict'
import { test } from 'node:test'
import { productLinks } from '../dist/server/shared/product-links.js'

test('Noon UAE preserves the exact child offer without needing a title', () => {
  const product = { marketplace: 'Noon UAE', title: null, noonSku: 'ZEFC78EADB82659945B00Z-1' }
  assert.equal(productLinks(product).productPage,
    'https://www.noon.com/uae-en/product/ZEFC78EADB82659945B00Z/p/?o=zefc78eadb82659945b00z-1')
})

test('Noon product pages use the regional storefront and parent SKU', () => {
  const uae = productLinks({ marketplace: 'Noon UAE', title: 'Flashforge Adventurer 5M High Speed 3D Printer',
    noonSku: 'ZD7A5517C57E62DF88322Z-2', partnerSku: 'internal', pskuCode: 'private' })
  assert.equal(uae.productPage, 'https://www.noon.com/uae-en/product/ZD7A5517C57E62DF88322Z/p/?o=zd7a5517c57e62df88322z-2')
  const ksa = productLinks({ marketplace: 'Noon KSA', title: 'Magnetic Car Phone Holder Black',
    noonSku: 'Z349583D8897221669A4DZ-1' })
  assert.equal(ksa.productPage, 'https://www.noon.com/saudi-en/magnetic-car-phone-holder-black/Z349583D8897221669A4DZ/p/')
  assert.equal(uae.sellerCatalogue, 'https://noon-catalog.noon.partners/')
  assert.equal(ksa.sellerCatalogue, uae.sellerCatalogue)
})

test('missing or unsafe identifiers cannot substitute seller SKUs or change the destination', () => {
  for (const noonSku of [null, undefined, '../foo', 'N70211556V?redirect=bad', 'https://example.org']) {
    const links = productLinks({ marketplace: 'Noon UAE', title: 'Sample', noonSku, partnerSku: 'N70211556V' })
    assert.equal(links.productPage, null)
    assert.ok(links.sellerCatalogue)
  }
  assert.equal(productLinks({ marketplace: 'Noon UAE', noonSku: 'N70211556V', title: null }).productPage, null)
  assert.equal(productLinks({ marketplace: 'Amazon UAE' }), null)
})

test('Trendyol uses content ID independently of barcode and variant ID', () => {
  const product = { marketplace: 'Trendyol UAE', contentId: 996486592, id: 1234, barcode: '000' }
  assert.deepEqual(productLinks(product), {
    productPage: 'https://www.trendyol.com/ty/ty-p-996486592',
    sellerCatalogue: 'https://partner.trendyol.com/ae/product-listing/on-sale',
  })
  for (const contentId of [0, -1, 1.2, '123', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(productLinks({ ...product, contentId }).productPage, null)
  }
})

test('Seller Lab uses the parent SKU, PSKU code and project from the same listing', () => {
  const product = { marketplace: 'Noon UAE', noonSku: 'Z0123456789ABCDEF0123Z-2',
    projectCode: 'PRJ12345', pskuCode: 'ab'.repeat(16), partnerSku: 'private' }
  const links = productLinks(product)
  assert.equal(links.sellerPage,
    'https://noon-catalog.noon.partners/en/catalog/Z0123456789ABCDEF0123Z/d?code=' +
    product.pskuCode + '&offerTab=noon&project=PRJ12345')
  const ksa = productLinks({ ...product, marketplace: 'Noon KSA', projectCode: 'PRJ98765', pskuCode: 'cd'.repeat(16) })
  assert.equal(new URL(ksa.sellerPage).searchParams.get('project'), 'PRJ98765')
  assert.equal(new URL(ksa.sellerPage).searchParams.get('code'), 'cd'.repeat(16))
  for (const change of [{ noonSku: null }, { noonSku: '../bad' }, { projectCode: undefined },
    { projectCode: 'PRJ123&other=1' }, { pskuCode: null }, { pskuCode: 'invalid' }]) {
    const fallback = productLinks({ ...product, ...change })
    assert.equal(fallback.sellerPage, null)
    assert.equal(fallback.sellerCatalogue, 'https://noon-catalog.noon.partners/')
  }
})
