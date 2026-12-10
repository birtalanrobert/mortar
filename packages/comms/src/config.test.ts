import { ConfigValidationError, loadConfig } from '@birtalanrobert/config';
import { describe, expect, it } from 'vitest';
import { whatsAppEnvSchema } from './config';

describe('whatsAppEnvSchema', () => {
  it('reads an unset WHATSAPP_TEMPLATES as no templates', () => {
    expect(loadConfig({ schema: whatsAppEnvSchema, source: {} }).WHATSAPP_TEMPLATES).toEqual({});
  });

  it('reads the content SIDs by key and language', () => {
    const templates = { 'booking.reminder24h': { ro: 'HX1', hu: 'HX2' } };
    const config = loadConfig({
      schema: whatsAppEnvSchema,
      source: { WHATSAPP_TEMPLATES: JSON.stringify(templates) },
    });
    expect(config.WHATSAPP_TEMPLATES).toEqual(templates);
  });

  it('refuses a value that is not JSON, naming what it expected', () => {
    expect(() =>
      loadConfig({ schema: whatsAppEnvSchema, source: { WHATSAPP_TEMPLATES: '{not json' } }),
    ).toThrow(/expected a JSON object of content SIDs/);
  });

  it('refuses JSON of the wrong shape', () => {
    expect(() =>
      loadConfig({
        schema: whatsAppEnvSchema,
        source: { WHATSAPP_TEMPLATES: JSON.stringify({ 'booking.reminder24h': 'HX1' }) },
      }),
    ).toThrow(ConfigValidationError);
  });
});
