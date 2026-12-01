# {{ $params.name }}

{{ $params.description }}

## Pages

<!-- @content -->

## Offline copy

Installed packages ship these pages, version-matched, at <code>node_modules/{{ $params.name }}/docs/</code>.

## API

No generated API pages yet. The type declarations the package ships, <code>node_modules/{{ $params.name }}/dist/*.d.ts</code>, carry the TSDoc of every export.
