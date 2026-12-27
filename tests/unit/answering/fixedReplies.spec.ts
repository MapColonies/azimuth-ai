import { describe, expect, it } from 'vitest';
import { handoffMessage, refusedMessage } from '@src/answering/fixedReplies';
import { replyLanguageOf } from '@src/answering/language';

describe('fixed replies', () => {
  it('should pick the language of the question by its script', () => {
    expect(replyLanguageOf('How do I get heights?')).toBe('en');
    expect(replyLanguageOf('איך מקבלים גבהים משירות ה-DEM?')).toBe('he');
    expect(replyLanguageOf('איך משתמשים ב-GetCapabilities')).toBe('he');
  });

  it('should refuse in the language of the question', () => {
    expect(refusedMessage('en')).toContain('only help with MapColonies services');
    expect(refusedMessage('he')).toMatch(/[֐-׿]/);
    expect(refusedMessage('he')).toContain('MapColonies');
  });

  describe('hand-off', () => {
    it('should name the configured contact only', () => {
      const message = handoffMessage({ contactName: 'the Geo Support desk' }, 'en');

      expect(message).toContain('Please contact the Geo Support desk.');
      expect(message).not.toContain('(');
      expect(message).not.toContain(' in ');
    });

    it('should add the channel and the URL when they are configured', () => {
      const message = handoffMessage(
        { contactName: 'the Geo Support desk', channel: '#geo-support', contactUrl: 'https://support.example.test/geo' },
        'en'
      );

      expect(message).toContain('Please contact the Geo Support desk in #geo-support (https://support.example.test/geo).');
    });

    it('should be localised for Hebrew with the same contact', () => {
      const message = handoffMessage(
        { contactName: 'the Geo Support desk', channel: '#geo-support', contactUrl: 'https://support.example.test/geo' },
        'he'
      );

      expect(message).toMatch(/[֐-׿]/);
      expect(message).toContain('יש לפנות אל the Geo Support desk בערוץ #geo-support (https://support.example.test/geo).');
      expect(message).not.toContain('Please contact');
    });

    it('should say that the real contact is not configured yet, by default', () => {
      expect(handoffMessage({ contactName: 'the MapColonies support contact (not configured yet)' }, 'en')).toContain('not configured yet');
    });
  });
});
