import 'reflect-metadata';
import { Injectable } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { fixedTime, now, systemTime, useTimeSource, type TimeSource } from '../time';
import { InjectTime, MORTAR_TIME, TimeModule } from './time.module';

afterEach(() => {
  useTimeSource(systemTime);
});

@Injectable()
class NeedsTime {
  constructor(@InjectTime() readonly time: TimeSource) {}
}

describe('TimeModule', () => {
  it('installs the source while it is constructed and offers it for injection', async () => {
    const source = fixedTime('2032-02-02T02:02:02Z');

    const module = await Test.createTestingModule({
      imports: [TimeModule.forRoot({ source })],
      providers: [NeedsTime],
    }).compile();

    // Every package reads `now()`, not the injected value, and must agree with it.
    expect(now().toISOString()).toBe('2032-02-02T02:02:02.000Z');
    expect(module.get(NeedsTime).time).toBe(source);
    expect(module.get(MORTAR_TIME)).toBe(source);
  });

  it('defaults to the machine clock', () => {
    const module = TimeModule.forRoot();
    const provider = module.providers?.[0] as { provide: symbol; useValue: unknown };

    expect(provider.provide).toBe(TimeModule.token());
    expect(provider.useValue).toBe(systemTime);
  });

  it('builds the source from a factory, and installs what it built', async () => {
    const source = fixedTime('2033-03-03T03:03:03Z');

    const module = await Test.createTestingModule({
      imports: [TimeModule.forRootAsync({ useFactory: () => source })],
    }).compile();

    expect(module.get(MORTAR_TIME)).toBe(source);
    expect(now().toISOString()).toBe('2033-03-03T03:03:03.000Z');
  });
});
