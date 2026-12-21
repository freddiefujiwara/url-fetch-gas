# General Purpose URL Fetcher API (GAS)

This is a Google Apps Script (GAS) web application that fetches the content of any provided URL.

## Features

- Fetches content from any HTTP/HTTPS URL.
- Returns a structured JSON response.
- Validates URL format and handles fetch errors.

## Usage

Once deployed as a Web App, you can access it via a GET request:

`GET https://script.google.com/macros/s/<deployment-id>/exec?u=https://example.com`

### Query Parameters

- `u` (required): The target URL to fetch (must start with `http://` or `https://`).

### Response Format

#### Success (200 OK)

```json
{
  "url": "https://example.com",
  "content": "<html>...</html>",
  "error": null
}
```

#### Error

```json
{
  "url": null,
  "content": null,
  "error": "Error: Missing required parameter: u"
}
```

## Development

### Prerequisites

- Node.js
- npm

### Setup

```bash
npm install
```

### Testing

Run tests using Vitest:

```bash
npm test
```

## Code Explanation

- `doPost(e)`: POST proxy for other GAS projects. It requires the
  dedicated `TOKEN_PROXY` script property (the read-only GET tokens
  are refused) and forwards only to https hosts listed in the
  `PROXY_ALLOWED_HOSTS` script property: comma-separated exact
  hostnames, where `*.example.com` matches subdomains of
  `example.com` but not the apex itself. While either property is
  unset, POST forwarding is disabled (fail closed). Redirects are
  never followed: a 3xx response is returned as-is (status, headers
  including `Location`, content), so callers must handle it
  themselves and must not blindly retry non-idempotent requests.
  `{ token, action: 'urlfetch_stats' }` returns the per-caller
  daily UrlFetch counts instead of forwarding. Counts are flushed
  to script properties at the exit of every request (threshold 1):
  the proxy normally fetches once per request, so a higher exit
  threshold would drop normal usage from the aggregate; the extra
  Properties read/write per request is acceptable at normal volume
  because aggregate accuracy is the point of the meter.
- `doGet(e)`: The entry point for GET requests.
- URL Validation: Ensures the `u` parameter is present and correctly formatted.
- `UrlFetchApp`: Used to fetch external data.
- `ContentService`: Used to return the response as a JSON string with the correct MIME type.
