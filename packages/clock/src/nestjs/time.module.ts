import { Global, Inject, Module, type DynamicModule, type Provider } from '@nestjs/common';
import { systemTime, useTimeSource, type TimeSource } from '../time';

/** Injection token for the process's time source. */
export const MORTAR_TIME = Symbol.for('@birtalanrobert/clock/MORTAR_TIME');

/**
 * Injects the time source, for an application's own code.
 *
 *   constructor(@InjectTime() private readonly time: TimeSource) {}
 *
 * The packages themselves read it through `now()`; this is for the code built
 * on them, which may prefer to receive it.
 */
export const InjectTime = () => Inject(MORTAR_TIME);

export interface TimeModuleOptions {
  /** The source every package reads. The machine's clock if omitted. */
  source?: TimeSource;
}

export interface TimeModuleAsyncOptions {
  /** Providers the factory needs, such as the configuration. */
  inject?: Array<string | symbol | (new (...args: never[]) => unknown)>;
  /** Builds the source, typically from configuration. */
  useFactory: (...args: never[]) => TimeSource | Promise<TimeSource>;
}

/**
 * Installs the process's time source while the module is constructed, before
 * the application accepts a request, and offers it for injection.
 *
 * Installed rather than only provided, because most readings of the time
 * happen in code that is not constructed by Nest — a pure function deciding
 * whether a token has expired, a migration writing a row — and every one of
 * them has to agree with the code that is.
 */
@Global()
@Module({})
export class TimeModule {
  /** The injection token, for `inject:` arrays. */
  static token(): symbol {
    return MORTAR_TIME;
  }

  static forRoot(options: TimeModuleOptions = {}): DynamicModule {
    const source = options.source ?? systemTime;
    useTimeSource(source);

    const provider: Provider = { provide: MORTAR_TIME, useValue: source };
    return { module: TimeModule, providers: [provider], exports: [provider] };
  }

  static forRootAsync(options: TimeModuleAsyncOptions): DynamicModule {
    const provider: Provider = {
      provide: MORTAR_TIME,
      inject: options.inject ?? [],
      useFactory: async (...args: never[]) => {
        const source = await options.useFactory(...args);
        useTimeSource(source);
        return source;
      },
    };
    return { module: TimeModule, providers: [provider], exports: [provider] };
  }
}
