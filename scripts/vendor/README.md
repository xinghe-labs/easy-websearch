# Bundled TOML parsers

The installers use these parsers to validate Codex configuration and find the
exact source ranges to edit. They run with the existing Node or Python runtime.

| Source | Release | License |
| --- | --- | --- |
| [smol-toml](https://www.npmjs.com/package/smol-toml/v/1.3.4) | 1.3.4 | [BSD-3-Clause](smol-toml/LICENSE) |
| [Tomli](https://pypi.org/project/tomli/2.0.2/) | 2.0.2 | [MIT](tomli/LICENSE) |

`smol-toml` includes the released parser modules from `dist/`. Its local
`package.json` declares ESM for those files. `tomli` includes the pure Python
parser from the `py3-none-any` wheel.

The bundled `smol-toml` parser has local corrections for Unicode scalar
validation, TOML whitespace, strings ending with escaped backslashes,
lossless integer parsing, and calendar date validation.
