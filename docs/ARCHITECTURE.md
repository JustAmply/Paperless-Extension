# Architecture

## Browser compatibility

A portal can generate a PDF with a POST or a single-use link. Replaying a
navigation can consume the link or produce a different document. Chrome
157 introduced replay from the browser's buffer before the original URL
receives another request. A direct Blob URL can outlive the page that
created it.

## Upload outcomes

A lost response can conceal an accepted upload. An automatic retry can
create a duplicate. Paperless acknowledges receipt first and reports the
import separately. Chrome can terminate an extension service worker while
it is waiting for a long request, so the offscreen document owns transfers
and their status checks.

## Upstream contracts

- [Chrome MIME handling](https://developer.chrome.com/docs/extensions/reference/api/mimeHandler)
- [Chrome service worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle)
- [Paperless upload and import API](https://github.com/paperless-ngx/paperless-ngx/blob/dev/docs/api.md#posting-documents-file-uploads)
- [Legacy task serializer](https://github.com/paperless-ngx/paperless-ngx/blob/v2.20.15/src/documents/serialisers.py) and [current task model](https://github.com/paperless-ngx/paperless-ngx/blob/dev/src/documents/models.py)
