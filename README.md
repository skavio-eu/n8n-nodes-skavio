# n8n-nodes-skavio

This is an n8n community node. It lets you use the [Skavio](https://getskavio.com/?utm_source=n8n&utm_medium=community_node) Processing API in your n8n workflows: extract invoice data, recognize text (OCR), transcribe audio and video, create meeting minutes, and convert, merge and compress PDF, Office and image files.

Invoice and receipt extraction: We process documents issued in the United States and the European Union. Unusable documents (unreadable, rotated or from outside the US and EU) are returned and not charged.


[n8n](https://n8n.io/) is a [fair-code licensed](https://docs.n8n.io/sustainable-use-license/) workflow automation platform.

- [Installation](#installation)
- [Operations](#operations)
- [Credentials](#credentials)
- [Usage](#usage)
- [Pricing](#pricing)
- [Compatibility](#compatibility)
- [Resources](#resources)

## Installation

Follow the [installation guide](https://docs.n8n.io/integrations/community-nodes/installation/) in the n8n community nodes documentation. The package name is `n8n-nodes-skavio`.

## Operations

| Resource | Operation | What it does | Output |
|---|---|---|---|
| Invoice | Extract Data | Extracts supplier, invoice number, dates, totals and VAT from an invoice or receipt (PDF or image). You can add your own fields and instructions. | `fields` (flat JSON), `data` (full result), binary `data.json`, `data.xlsx`, `data.csv` |
| Document | Recognize Text (OCR) | Recognizes text in a scanned PDF or image | `text`, or a searchable PDF, or a DOCX |
| Document | Convert Office File to PDF | DOC, DOCX, ODT, RTF, XLS, XLSX, ODS, PPT, PPTX, ODP to PDF | binary PDF |
| PDF | Convert to Word | PDF to editable DOCX | binary DOCX |
| PDF | Merge | Merges 2 to 20 PDFs in the given order | binary PDF |
| PDF | Compress | Reduces PDF file size | binary PDF |
| Image | Compress | JPG, PNG, WEBP, HEIC, TIFF and more; output WEBP, JPG or PNG | binary image |
| Image | Convert to PDF | Image to PDF | binary PDF |
| Audio and Video | Transcribe | Speech to text (TXT) or subtitles (SRT) | `text`, binary file |
| Audio and Video | Create Meeting Minutes | Transcript plus summary, decisions and action items | `text`, binary TXT, DOCX, PDF |
| Job | Get Result | Gets a job that was still processing when the node stopped waiting | as above |
| Wallet | Get Balance | Credit balance of your Skavio company wallet | `company_id`, `balance` |

Every file operation:

1. uploads the input binary field(s);
2. asks Skavio for a price estimate;
3. starts the job with the estimate as the spending cap (`max_credits`) and an idempotency key, so a retried execution never charges twice;
4. waits for the result (up to 10 minutes by default);
5. downloads the result files. Downloads follow a signed storage URL that is fetched **without** your API key.

The first result file is in the binary field `data`, further files in `data_1`, `data_2`, …

**Options** (file operations):
- **Wait for Completion**: on by default. Turn it off to get the `job_id` immediately.
- **Max Wait (Minutes)**: default 10. A longer job returns its `job_id`; fetch it later with **Job → Get Result**.
- **Download Result Files**: on by default.
- **Delete From Skavio After Download**: on by default. Removes the job and the uploaded files from Skavio storage after the download.
- **Idempotency Key**: by default it is derived from the uploaded files.

## Credentials

1. Create a Skavio account at [getskavio.com](https://getskavio.com/login/?mode=register&utm_source=n8n&utm_medium=community_node). New verified accounts get free trial credits.
2. Open the [API portal](https://getskavio.com/developers/portal/?utm_source=n8n&utm_medium=community_node) and create an API key.
3. In n8n, create a **Skavio API** credential and paste the key. Leave **Base URL** at `https://getskavio.com`.

n8n checks the credential with `GET /v1/wallet`.

## Usage

**Invoices from email to a spreadsheet:** Email Trigger (IMAP) → Skavio *Invoice → Extract Data* (Input Binary Field `attachment_0`) → Google Sheets *Append Row* mapped from `{{$json.fields.supplier}}`, `{{$json.fields.total}}`, …

**Meeting minutes:** Google Drive Trigger (new file in folder) → Google Drive *Download* → Skavio *Audio and Video → Create Meeting Minutes* → Gmail *Send* with `{{$json.text}}` and the DOCX attached.

**Merge PDFs:** put the PDFs into one item as binary fields `data`, `data_1`, … (for example with the *Merge* or *Aggregate* node), then Skavio *PDF → Merge*. Leave **Input Binary Fields** at `data` to merge all binary fields of the item in their order, or list them, e.g. `cover, data, appendix`.

Errors explain what to fix:
- `401`: check the API key;
- `402`: not enough credits, with a top-up link.

With *Continue On Fail*, the message is returned in `error`.

## Pricing

Skavio is prepaid with credits (1 USD = 1,000 credits), no subscription required. Examples: invoice extraction 29 credits per page, OCR 4 credits per page, transcription 9 credits per minute, meeting minutes 17 credits per minute, file conversion from 3 credits. See [pricing](https://getskavio.com/pricing/?utm_source=n8n&utm_medium=community_node). Every job is capped at its estimate.

## Compatibility

Tested with n8n 2.49.8 (self-hosted, Docker) and Node.js 20. Requires n8n 1.0 or later.

## Resources

- [Skavio API reference](https://getskavio.com/developers/api-reference/?utm_source=n8n&utm_medium=community_node)
- [n8n community nodes documentation](https://docs.n8n.io/integrations/#community-nodes)
- Support: support@getskavio.com

## Development

```bash
npm ci --ignore-scripts
npm run lint
npm test            # builds, then runs the offline tests against test/mock_skavio.js
npm run dev         # n8n with this node (needs Docker or Podman)
```

`test/e2e-docker.sh` runs three workflows in a real n8n container against the mock.

## License

[MIT](LICENSE.md)

## Skavio links

- Website: [getskavio.com](https://getskavio.com/?utm_source=github&utm_medium=readme)
- German-language document tools: [dokutakt.de](https://dokutakt.de/?utm_source=github&utm_medium=readme)
- Articles: [DEV](https://dev.to/skavioeu) · [Medium](https://medium.com/@skavioeu)
