export const listing = {
  sku: 'SELLER-SKU-1',
  summaries: [{
    marketplaceId: 'A2VIGQ35RCS4UG',
    asin: 'B0AMAZON001',
    itemName: 'Fixture Listing Title',
    mainImage: { link: 'https://images.example/main.jpg', height: 500, width: 500 },
  }],
  fulfillmentAvailability: [
    { fulfillmentChannelCode: 'DEFAULT', quantity: 0 },
    { fulfillmentChannelCode: 'AMAZON_EU', quantity: 7 },
  ],
}

export const secondListing = {
  sku: 'SELLER-SKU-2',
  summaries: [{
    marketplaceId: 'A2VIGQ35RCS4UG',
    asin: 'B0AMAZON002',
    itemName: 'Second Listing Title',
  }],
  fulfillmentAvailability: [{ fulfillmentChannelCode: 'DEFAULT', quantity: 0 }],
}

export const listingDetails = {
  sku: 'SELLER-SKU-1',
  summaries: [{
    marketplaceId: 'A2VIGQ35RCS4UG',
    asin: 'B0AMAZON001',
    productType: 'ELECTRONICS',
    conditionType: 'new_new',
    status: ['BUYABLE'],
    itemName: 'Fixture Amazon listing detail title',
    createdDate: '2025-01-01T00:00:00Z',
    lastUpdatedDate: '2026-05-01T00:00:00Z',
    mainImage: { link: 'https://images.example/details-main.jpg' },
  }],
  attributes: {
    product_description: [
      { value: 'Verified fixture description.', language_tag: 'en_AE', marketplace_id: 'A2VIGQ35RCS4UG' },
      { value: 'Other marketplace description.', language_tag: 'en_US', marketplace_id: 'ATVPDKIKX0DER' },
    ],
    bullet_point: [
      { value: 'Fixture bullet point.', language_tag: 'en_AE', marketplace_id: 'A2VIGQ35RCS4UG' },
    ],
    external_product_identifier: [
      { value: '6290000000000', marketplace_id: 'A2VIGQ35RCS4UG' },
    ],
  },
  issues: [{ code: '18027', message: 'Fixture issue', marketplaceIds: ['A2VIGQ35RCS4UG'] }],
  relationships: [{ marketplaceId: 'A2VIGQ35RCS4UG', type: 'VARIATION' }],
  productTypes: [{ marketplaceId: 'A2VIGQ35RCS4UG', productType: 'ELECTRONICS' }],
}

export const secondListingDetails = {
  sku: 'SELLER-SKU-2',
  summaries: [{
    marketplaceId: 'A2VIGQ35RCS4UG',
    asin: 'B0AMAZON002',
    itemName: 'Second listing detail title',
  }],
}

export const catalog = {
  asin: 'B0AMAZON001',
  summaries: [
    { marketplaceId: 'OTHER', itemName: 'Wrong Marketplace Title' },
    { marketplaceId: 'A2VIGQ35RCS4UG', itemName: 'Fixture Catalog Title' },
  ],
  images: [
    { marketplaceId: 'OTHER', images: [{ variant: 'MAIN', link: 'https://images.example/other.jpg' }] },
    { marketplaceId: 'A2VIGQ35RCS4UG', images: [
      { variant: 'PT01', link: 'https://images.example/secondary.jpg' },
      { variant: 'MAIN', link: 'https://images.example/catalog-main.jpg' },
    ] },
  ],
}

export const secondCatalog = {
  asin: 'B0AMAZON002',
  summaries: [{ marketplaceId: 'A2VIGQ35RCS4UG', itemName: 'Second Catalog Title' }],
  images: [{ marketplaceId: 'A2VIGQ35RCS4UG', images: [
    { variant: 'MAIN', link: 'https://images.example/second-main.jpg' },
  ] }],
}

export const fbaInventory = {
  payload: {
    inventorySummaries: [{
      sellerSku: 'SELLER-SKU-1',
      asin: 'B0AMAZON001',
      fnSku: 'X00FNSKU001',
      productName: 'Fixture FBA Title',
      totalQuantity: 18,
      inventoryDetails: {
        fulfillableQuantity: 4,
        inboundWorkingQuantity: 1,
        inboundShippedQuantity: 2,
        inboundReceivingQuantity: 3,
        reservedQuantity: {
          totalReservedQuantity: 5,
          pendingCustomerOrderQuantity: 2,
          pendingTransshipmentQuantity: 1,
          fcProcessingQuantity: 2,
        },
        researchingQuantity: { totalResearchingQuantity: 1 },
        unfulfillableQuantity: {
          totalUnfulfillableQuantity: 2,
          customerDamagedQuantity: 1,
          warehouseDamagedQuantity: 1,
          distributorDamagedQuantity: 0,
          carrierDamagedQuantity: 0,
          defectiveQuantity: 0,
          expiredQuantity: 0,
        },
      },
    }],
  },
  pagination: { nextToken: 'fba-next-page' },
}

export const secondFbaInventory = {
  payload: {
    inventorySummaries: [{
      sellerSku: 'SELLER-SKU-2',
      asin: 'B0AMAZON002',
      fnSku: 'X00FNSKU002',
      productName: 'Second FBA Title',
      totalQuantity: 0,
      inventoryDetails: { fulfillableQuantity: 0 },
    }],
  },
  pagination: {},
}
