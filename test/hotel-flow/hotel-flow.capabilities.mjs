import { randomInt } from 'node:crypto';
import { ProgrammaticToolRegistry } from '@picoflow/core';
import {
  HotelSearchCriteriaSchema,
  toHotelPricingSearchRequest,
} from '../../src/tools/hotel-pricing-contract.ts';
import { searchHotelsViaMcp } from '../../src/tools/hotel-pricing-mcp-client.ts';
import { PricingEngine } from '../../src/myflow/hotel-flow/backend/pricing-engine.ts';
import { GenChart } from '../../src/myflow/hotel-flow/gen-chart.ts';

const scenarioDate = '2027-07-15';

export function createHotelCapabilities() {
  return new ProgrammaticToolRegistry([
    {
      name: 'hotel_search',
      async invoke(input) {
        const criteria = HotelSearchCriteriaSchema.parse(input);
        const start = Date.parse(criteria.cDate.start);
        const end = Date.parse(criteria.cDate.end);
        if (!(start > Date.parse(scenarioDate) && end > start)) {
          return { error: 'Ask for a future check-in date and a later checkout date.' };
        }
        const hotels = await searchHotelsViaMcp(toHotelPricingSearchRequest(criteria));
        return { hotels, criteria };
      },
    },
    {
      name: 'hotel_comparison',
      async invoke({ criteria, feature, hotels }) {
        const date = new Date(criteria.cDate.start);
        const dates = hotels[0].prices.map((_, index) => {
          const day = new Date(date);
          day.setUTCDate(date.getUTCDate() + index);
          return day.toISOString().slice(0, 10);
        });
        const details = await PricingEngine.fetchHotels(hotels.map(({ hotelName }) => hotelName));
        const columns = hotels.map(({ hotelName, prices, total }, index) => {
          const { amenities, roomType, airport, cityCenter } = details[index];
          const features = {
            price: () => ({ ...GenChart.createJsonObject(dates, prices), total: GenChart.formatCurrency(total) }),
            amenities: () => GenChart.flattenObject(amenities),
            roomType: () => GenChart.transRoomType(roomType),
            distance: () => ({ airport: airport ?? 'Unknown', cityCenter: cityCenter ?? 'Unknown' }),
          };
          return { hotelName, ...features[feature]() };
        });
        const chart = ['amenities', 'roomType'].includes(feature) ? GenChart.transAmenities(columns) : columns;
        return GenChart.getChart(chart);
      },
    },
    {
      name: 'booking_reference',
      async invoke() {
        return randomInt(100000, 1000000);
      },
    },
  ]);
}
