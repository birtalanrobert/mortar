# @birtalanrobert/files

Pre-signed direct upload, per-tenant key scoping, virus scanning, envelope
encryption and retention.

## Using it in a NestJS application

```ts
import { FilesModule } from '@birtalanrobert/files/nestjs';
import { S3Storage, ClamAvScanner, EnvelopeCrypto, LocalMasterKey } from '@birtalanrobert/files';

@Module({
  imports: [
    // …config, logger, database…
    FilesModule.forRootAsync({
      inject: [ConfigModule.token()],
      useFactory: (config: AppConfig) => ({
        storage: new S3Storage({
          bucket: config.S3_BUCKET,
          region: config.S3_REGION,
          endpoint: config.S3_ENDPOINT, // MinIO locally
          forcePathStyle: !!config.S3_ENDPOINT,
          credentials: { accessKeyId: config.S3_KEY, secretAccessKey: config.S3_SECRET },
        }),
        scanner: new ClamAvScanner({ host: config.CLAMAV_HOST, port: config.CLAMAV_PORT }),
        crypto: new EnvelopeCrypto(new LocalMasterKey(config.MASTER_KEY)),
        maxBytes: config.UPLOAD_MAX_BYTES,
      }),
    }),
  ],
})
export class AppModule {}
```

`@Global()`, and it provides `FilesService`. Register `fileEntities` and
`fileMigrations` with the database module.

**The ports are constructed by the application, not by the module.** Which
bucket, which endpoint, which scanner and whether files are encrypted are
deployment decisions; a module that reached for them itself would be reading
configuration nothing had validated.

Omit `scanner` at your peril — the default is `RefusingScanner`, which refuses
every upload. That is deliberate: see below.

## The shape, and why

A file goes from a client's phone to a professional's folder in three steps: the
API signs a URL, **the browser uploads to storage without touching the API**,
and the API is told afterwards.

The middle step is the reason for everything else. Proxying the bytes through
the API costs a request-sized chunk of memory per concurrent upload and puts the
API's timeout between a client on a train and finishing what they were asked to
do. The price is that the gap between step one and step three is real — rows sit
in `pending`, some of them for ever — which is what `sweepAbandoned` is for.

```ts
const { file, upload } = await files.beginUpload({
  tenantId,
  scope: `request/${requestId}`,
  filename: 'Extras de cont.pdf',
  contentType: 'application/pdf',
});

// …the browser PUTs to upload.url with upload.headers…

await files.confirmUpload(tenantId, file.id, { accepted: ['application/pdf'] });
```

**Send exactly the headers `presignUpload` returns, and no others.** A presigned
PUT is refused if it carries a header the signature did not cover, so that map
is the request rather than advice. Metadata is deliberately absent from it: the
SDK encodes it into the URL, and sending it as `x-amz-meta-*` headers as well is
what makes S3 answer "there were headers present in the request which were not
signed" — on the one request the API is not part of, so the only symptom is a
file that never appears.

## What `confirmUpload` does not trust

Everything after a direct upload is verification, because the client has just
told us something happened somewhere we were not watching.

- **The type is read from the bytes.** A `Content-Type` header and a filename
  extension are both claims made by whoever uploaded the file. Storing either as
  fact is how a document collection product eventually serves a professional an
  executable that a database row insists is a PDF.
- **The size is re-checked.** A presigned `PUT` does not enforce one, so a
  client can send whatever it likes to a URL signed for a small file.
- **Nothing reads the file before the scanner does.** No thumbnail, no assembly,
  no delivery. A professional downloads what their client sent.

## Keys

One bucket, with the tenant's id as the first path segment:

```
tenants/<tenantId>/<scope>/<fileId>.<ext>
```

The tenant comes first so that a bucket policy can name it — a role scoped to
`tenants/<id>/*` cannot reach another tenant's object however it is asked to. A
bucket per tenant gives the same isolation and then meets the account's bucket
limit somewhere in the low hundreds of customers.

Every segment is an id we generated. A filename is data, and data in a path is
how `../` and a null byte become somebody else's object; `safeFilename` exists
for `Content-Disposition` and is never used in a key.

`assertTenantOwns` is called before an object is read, deleted or signed for.
Row-level security governs the database; nothing governs the bucket except the
key handed to it, so the equivalent check is made explicitly and at the point of
use.

## Encryption

Optional, and the reason it exists is **erasure rather than confidentiality** —
the storage provider already encrypts at rest.

Each tenant has one data key. Files are encrypted with it; the key is stored
only wrapped by a master key. Erasing a tenant is then destroying one wrapped
key rather than finding and overwriting every object they ever uploaded, which
is the difference between an erasure request that can be honoured in seconds and
one that cannot honestly be honoured at all, because backups exist.

- AES-256-GCM, fresh IV per file. Reusing an IV under one key in GCM leaks the
  key stream and, with two messages, the authentication key itself.
- The object key is bound in as additional authenticated data, so a ciphertext
  copied under another tenant's prefix fails to open rather than opening into
  the wrong hands.
- `MasterKeyPort` is a port: `LocalMasterKey` for development, a KMS in a
  regulated deployment. Nothing above that line changes.

An encrypted file cannot be served by a presigned URL — the browser has no key —
so `downloadUrl` refuses and the application serves it through `read`. That is
slower, and it is the price of being able to destroy it.

## Archives

`createZip(entries, options)` writes a ZIP in memory. Folders come from the
entry paths — there are no directory records, because every extractor creates
the parents and writing them too would be two sources of truth about one tree.

```ts
const archive = createZip(
  [
    { path: 'Popescu_Ion/01_Bank_statement.pdf', content: statement },
    { path: 'Popescu_Ion/02_Signed_contract.pdf', content: contract },
  ],
  { modified: request.completedAt },
);
```

Written by hand rather than taken from a dependency: the essential format is two
hundred lines and has not changed since 1993, while every library that writes it
brings a stream stack and a supply chain. `node:zlib` supplies the only hard
part.

What it takes responsibility for:

- **Determinism.** Pass `modified` and the same input produces the same bytes,
  so a delivery retry hands the destination the file it already has rather than
  a second copy. Without it every entry is stamped with the start of 1980, which
  is the earliest MS-DOS dates reach.
- **Zip slip.** Leading slashes and `..` segments are stripped, so no
  extractor's carefulness is being relied upon.
- **UTF-8 names.** Flag bit 11 is set, without which `Ștefănescu` arrives as
  mojibake on a machine in another code page.
- **Compression that helps.** Entries are deflated, and stored instead whenever
  deflate produces something larger — which it does for every photograph and
  most PDFs.

Everything is held in memory, which suits a completed request and does not suit
a whole firm's history: past 4 GB it refuses rather than silently writing an
archive no tool can read, because the answer to that is ZIP64 and this is not
it.

## Lifecycle rules

`applyLifecycle` and `describeLifecycle` configure the provider's own expiry.

```ts
await storage.applyLifecycle([
  { id: 'backstop', expireAfterDays: 400, abortIncompleteUploadsAfterDays: 7 },
]);
```

This is a **backstop, not the policy**. Per-tenant retention is enforced by the
application, because a bucket holds every tenant and its rules are per prefix.
The rule matters for the failure the application cannot cover: a sweep that has
been broken for a month leaves documents in the bucket and nothing in the
application will say so. Set it to several times the longest retention any
tenant can choose.

`abortIncompleteUploadsAfterDays` is worth setting in every bucket. An
unfinished multipart upload holds storage, is not listed as an object, and is
billed — and a client closing a page mid-upload creates them.

Applying **replaces the whole configuration**, which is S3's semantics rather
than a choice made here: pass every rule the bucket should have. An empty list
removes it altogether — S3 refuses a configuration with zero rules, so that case
becomes a delete rather than an `InvalidArgument` where the caller meant "take
the backstop off".

One rule per prefix: two rules over the same prefix are rejected as
overlapping, so a prefix that wants both an expiry and an abort puts both in one
rule. MinIO accepts the abort setting and does not report it back; AWS does
both.

## Sweeping on a schedule

Neither sweep runs by itself. `sweepAbandoned(olderThan)` removes uploads
started before `olderThan` and never confirmed, with their objects;
`sweepExpired()` removes files whose `retainUntil` has passed. Both are methods
the product calls on a schedule, because the period, the schedule and the
record of each run are the product's to decide. With `@birtalanrobert/jobs`:

```ts
this.scheduler.register({
  name: 'files.sweep',
  intervalMs: 60 * 60 * 1000,
  run: async () => {
    // A day is long enough for any upload still in progress to finish.
    const abandoned = await files.sweepAbandoned(new Date(nowMs() - 24 * 60 * 60 * 1000));
    const expired = await files.sweepExpired();
    // Record both counts: a sweep that leaves no trace is not one to trust.
  },
});
```

Each call removes at most `limit` rows (500 by default) and answers how many it
removed; call it again while it answers `limit`. Both read the time from
`@birtalanrobert/clock`, so a test that fixes the clock decides what is due.

**Under forced row-level security a sweep sees only the tenant bound to its
transaction**, and with none bound it sees nothing, removes nothing and answers 0. Run it once per tenant, inside a transaction bound to that tenant, and pass
that transaction's manager as the last argument. Do not reach for a role that
bypasses row-level security to sweep everything at once: `tenancy`'s check
refuses such a role, and a sweep is where a mistake costs the most.

## Scanning

`ScannerPort`, with `ClamAvScanner` speaking `clamd`'s INSTREAM protocol
directly. The protocol is about eighty lines; a dependency for that is a
supply-chain surface for no benefit.

The default when nothing is configured is `RefusingScanner`, which refuses
everything. A misconfiguration that silently disables virus scanning is
indistinguishable from working software right up until it matters; one that
refuses uploads is noticed within minutes of a deployment.

## Testing

`MemoryStorage` implements the whole port in a `Map`. It is exported rather than
kept beside the tests because every service that consumes `StoragePort` lives in
another repository and needs a way to test its upload flow without a bucket —
otherwise each writes a fake that disagrees with the interface in its own way.

Its presigned URLs are not real and nothing can upload to them, which is
correct: a test that simulates the browser's PUT calls `put`, and one that
simulates an upload that never arrived simply does not.

Four methods exist only for tests, and each earns its place:

|                                   |                                                                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keys`, `has(key)`                | Assert on what a cleanup removed, without `get`'s `NotFoundError`                                                                                       |
| `clear()`                         | Empty it between tests — one instance is normally shared across a file, and objects otherwise accumulate until an assertion passes for the wrong reason |
| `failOn(key)`, `stopFailing(key)` | Make one object refuse every operation. Real buckets fail one object at a time, and the behaviour worth testing is what the caller does about it        |

## Cache headers

`put` and `presignUpload` take a `cacheControl`, and it goes on the object
rather than on a response, because what serves these files is a CDN this
application never speaks to. A rendered derivative is immutable — its key names
its content — so `public, max-age=31536000, immutable` is the honest header for
one. Do not set it on an original somebody uploaded: that key can be reused.

## The image pipeline

`@birtalanrobert/files/images` — a subpath, because it needs `sharp` and most
consumers of this package do not. `sharp` is an **optional peer dependency**:
install it in the service that renders images, and nothing else pays for a
hundred megabytes of native binaries.

```ts
import { renderImage } from '@birtalanrobert/files/images';

const rendered = await renderImage(uploaded, {
  sizes: [
    { name: 'thumb', width: 160 },
    { name: 'card', width: 640 },
    { name: 'full', width: 1600 },
  ],
  formats: ['avif', 'webp', 'jpeg'],
  placeholder: 'blur',
});
```

Sizes are named rather than numbered, and the names are the product's. A stored
key of `card` survives the day somebody decides cards are 720 wide; a key of
`640` does not.

Four things happen, and each is a defect somewhere that skipped it:

- **Orientation is applied**, and the returned `width` and `height` are the
  _displayed_ ones. A phone stores a portrait photograph as a landscape one plus
  an EXIF flag; reserving the stored shape produces exactly the layout shift the
  placeholder was added to prevent.
- **Metadata is dropped**, and the customer's coordinates with it. This is
  sharp's default rather than a call made here — and there is a test asserting
  it, because the day somebody adds `withMetadata()` to keep a colour profile,
  the coordinates come back too.
- **Nothing is enlarged.** A 400-pixel photograph asked for a 1600-pixel
  derivative stays 400 wide.
- **A dominant colour is measured** — `#rrggbb`, always — so the box is filled
  before the picture lands. `placeholder: 'blur'` adds a `data:` URI of a few
  hundred bytes as well.

Input is identified by its bytes, not its name or its `Content-Type`, and
anything that is not a raster photograph raises `UnsupportedImageError`. The
refusal that matters is not a text file called `photo.jpg`: it is an SVG, which
libvips will rasterise happily and which is a document format with a script
engine and a URL loader in it.

`maxPixels` guards decompression: a hundred-kilobyte PNG of one flat colour
decodes to gigabytes, and a worker that meets one is killed by the kernel rather
than raising anything anybody sees.

Encoding runs one derivative at a time. sharp already threads each operation,
so encoding six AVIFs at once finishes no sooner and holds six decoded images in
memory while it does.

## Printing cards with a code on them

`@birtalanrobert/files/print` lays out table tents, counter posters and anything
else that is a QR code with words around it. It is the artefact that makes a
product exist in a shop: a venue that has signed up and not printed its tents
has not started, and "design twenty cards with a different code on each" is the
step where they stop.

```ts
import { printableCards } from '@birtalanrobert/files/print';

const pdf = await printableCards(
  tables.map((table) => ({
    url: `https://order.example/t/${table.code}`,
    heading: table.label,
    caption: 'Scanați pentru a comanda',
    footnote: venue.name,
  })),
  { font, boldFont, format: 'tent', brandColour: venue.colour },
);
```

Three formats, and each is a physical object rather than a page size:

- **`a4`** — one card to a sheet. A poster for a counter or a window.
- **`a5`** — two to a sheet, cut once along the marked line. Twenty tables is
  ten sheets and ten cuts rather than twenty half-empty pages.
- **`tent`** — one sheet with the card on it twice, the upper half turned
  through half a turn, folded along the dashed line. Both faces then read from
  opposite sides of the table. Printed the obvious way one of them is upside
  down, and the venue finds out after printing twenty.

**The words are yours.** This decides where a code, a heading, a caption and a
footnote go and where the paper folds; what any of them say is the product's, on
the same line this codebase already draws around notification templates.

### The parts that are decisions

- **The code is vector, not an image.** Merged into horizontal runs it is a
  couple of hundred rectangles rather than a thousand, and it stays sharp at
  whatever resolution the printer actually has. A rasterised code scaled to a
  60 mm square on a 1200 dpi printer is a blurred one, and a blurred code at the
  third attempt is a guest who gives up and asks for a menu.
- **Error correction defaults to `M`.** `L` is tempting because it makes the
  code smaller, and wrong for anything printed: a tent picks up a thumbprint and
  a ring of coffee within a week.
- **The code is black on white whatever `brandColour` is.** A tinted code reads
  on a phone in a showroom and fails on the one with a cracked lens in a dim
  dining room — and it fails silently, because the guest simply gives up. The
  heading is where a brand belongs.
- **`font` is required.** PDF's built-in fonts are WinAnsi-encoded, which has no
  `ș`, no `ț` and no `ő`; a default would work in development and throw on the
  first Romanian venue name — or, worse, print `Serban` for `Șerban`. TrueType,
  OpenType and WOFF bytes are all accepted.
- **The typeface is embedded whole.** `@pdf-lib/fontkit`'s subsetter drops
  glyphs from ordinary static TrueType fonts: `Masa 12` prints as `M   2` while
  the text layer still reads `Masa 12`, so it copies, searches and extracts
  correctly and is wrong only on paper. The cost is the font once per _document_
  — a sheet of twenty tables is one typeface and twenty codes.
- **The layout runs outside in.** The heading, caption and footnote claim their
  space from the top and the bottom and the code takes the largest square left
  over. The other way round — a fixed code size with text fitted around it — is
  what puts a heading through the quiet zone the first time a table is called
  "Terasa 12" instead of "12".
