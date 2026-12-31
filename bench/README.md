# Benchmarks

## Main content extraction

`content.ts` scores content extractors on a local copy of
[WCXB](https://github.com/murroughfoley/wcx) with the benchmark's own measure
(word-level F1, averaged over pages). No benchmark page is stored here.

    npx tsx bench/content.ts <path-to-wcxb> dev
    npx tsx bench/content.ts <path-to-wcxb> test

| Extractor                                | Dev F1 (1,497 pages) | Test F1 (511 pages) | ms per page, dev |
| ---------------------------------------- | -------------------: | ------------------: | ---------------: |
| **rs-trafilatura** (`trafilatura` 0.2.0) |            **0.847** |           **0.891** |               43 |
| Defuddle 0.19.13                         |                0.814 |               0.864 |              275 |
| Readability 0.6.0                        |                0.774 |               0.839 |               66 |
| dom-smoothie-js 0.16.0                   |                0.769 |               0.816 |              201 |
| Remove nav, header, footer               |                0.753 |               0.792 |               27 |

The choice was made on dev. The author of rs-trafilatura also wrote the
benchmark and developed on its dev split, so read the test column as the fairer
one. The winner's dev score was checked with the benchmark's `evaluate.py` and
matched (0.8471). Times come from a busy laptop and only show the order of size.
