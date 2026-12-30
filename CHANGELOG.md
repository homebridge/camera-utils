# Changelog

All notable changes to this project will be documented in this file. See [standard-version](https://github.com/conventional-changelog/standard-version) for commit guidelines.

## v4.0.2 (Pending Release)

### Other Changes

- chore(deps): dependency updates

## v4.0.1 (2026-12-26)

### Bug Fixes

* WebRTC: keep 2048 sent packets, not 128, for a viewer that reports them missing, so a large keyframe lost on the way can be sent again (#684) (@NorthernMan54)
* WebRTC: give the video and audio converters' sockets the larger receive buffer the camera's socket has; Linux dropped part of each large keyframe, so converted video froze (#684) (@NorthernMan54)
* WebRTC: convert video the Raspberry Pi's hardware encoder can play: Constrained Baseline, widths rounded to a multiple of 64 (other widths came out garbled), a camera's larger-than-asked stream (2592x1944) scaled down, SPS/PPS repeated with each keyframe, and the video held until the viewer connects; a portrait camera (a doorbell) now gets the tier that fits the size asked turned on its side, not its smallest (#680) (@NorthernMan54)

### Features

* WebRTC: two-way audio with the `talkback` option: the viewer's Opus goes to the speaker of an iOS 27 camera (#684) (@NorthernMan54)
* WebRTC: export `videoFilter`, `VideoEncoder` and `localAddressFor`, so a plugin can make its own stream from a camera (#680) (@NorthernMan54)

## v4.0.0 (2026-12-16)

### Breaking Changes

* require Node.js 22 or later (`engines` field added; several dependencies now require Node 22)
* add a package `exports` map (`.`, `./dist/*` and `./package.json` remain importable)

### Features

* add the WebRTC camera bridge as `@homebridge/camera-utils/webrtc`, moved from the Homebridge UI so the UI, Alexa and Google Smart Home plugins share one version; needs the optional peer dependency `werift` (#674) (@NorthernMan54)
* WebRTC: options for a viewer that is not on the local network (`iceServers`, `iceInterface`), plus `decodeTimeout`, `maxH264Level`, `preferSmallVideo`, `onStall`, `info` and more `BridgeStats` (#675) (@NorthernMan54)

### Bug Fixes

* `FfmpegProcess`: handle the child process `error` event, so a missing ffmpeg binary no longer crashes the host
* `RtpSplitter`: close the UDP socket when it emits an error, instead of leaking the handle
* `bindToPort`: remove the error listener once the bind finishes
* `srtp`: use `Buffer.subarray` in place of the deprecated `Buffer.slice`
* `reservePorts`: return an empty array when `count` is 0, instead of one port
* `ReturnAudioTranscoder.start()`: later calls return the first call's result, instead of writing the SDP and adding a message handler again
* WebRTC: use the Opus rate an iOS 27 camera really sends, fixing choppy audio and video stutter (#676) (@NorthernMan54)
* WebRTC: play cameras that send video under their own SRTP key

### Other Changes

* update dependencies (execa 10, systeminformation 6, ffmpeg-for-homebridge 2.2.2, TypeScript 6, ESLint 10, @antfu/eslint-config 10, Vitest 5, Vite 8, typedoc 0.28)
* add a `types` field to package.json
* remove the leftover Jest ESLint config from `test/`, so test files are linted again
* remove stale entries from `.npmignore`
* expand the test suite from 11 to 54 tests (about 92% line coverage)
* CI: align workflows with homebridge/ciao: one release workflow for latest, beta and alpha releases, publishing to npm with OIDC trusted publishing and provenance
* CI: GitHub pre-releases now include release notes built from the commits and the pending changelog section, using the shared script from homebridge/.github
* CI: add the docs check to the build, plus PR labeling and a check that PRs target a beta branch
* WebRTC: move to werift 0.29.4 and use its own type declarations, in place of the local stand-in types

### [3.0.0](https://github.com/homebridge/camera-utils/compare/v2.2.7...v3.0.0) (2024-11-03)

### Major Changes

* change to a esm module

### Other Changes

* update dependencies

### [2.2.7](https://github.com/homebridge/camera-utils/compare/v2.2.6...v2.2.7) (2024-11-03)

### Other Changes

* update dependencies
    * ffmpeg-for-homebridge `v2.1.7` which has FFmpeg `v7`

### [2.2.6](https://github.com/homebridge/camera-utils/compare/v2.2.5...v2.2.6) (2024-02-12)

### Other Changes

* update dependencies ([4238c9d](https://github.com/homebridge/camera-utils/commit/4238c9db9e7021b4f490cd47a07cfcc31489b736))

### [2.2.5](https://github.com/homebridge/camera-utils/compare/v2.2.4...v2.2.5) (2024-01-08)


### Features

* ffmpeg: Add optional stdout callback ([#584](https://github.com/homebridge/camera-utils/pull/584))

### Other Changes

* Add discord webhook to notify developers of new updates
* update dependencies ([f4348f1](https://github.com/homebridge/camera-utils/commit/f4348f1eb1f9d6e1058e46b50ae51bb9f2c70736))

### [2.2.4](https://github.com/homebridge/camera-utils/compare/v2.2.3...v2.2.4) (2023-11-05)


### Bug Fixes

* fix for lib folder missing ([#557](https://github.com/homebridge/camera-utils/issues/557))

### [2.2.3](https://github.com/homebridge/camera-utils/compare/v2.2.2...v2.2.3) (2023-11-05)


### Bug Fixes

* potential fix for lib folder missing ([#556](https://github.com/homebridge/camera-utils/issues/556))

### [2.2.2](https://github.com/homebridge/camera-utils/compare/v2.2.1...v2.2.2) (2023-11-05)


### Bug Fixes

* potential fix for lib folder missing ([#556](https://github.com/homebridge/camera-utils/issues/556))

### [2.2.1](https://github.com/homebridge/camera-utils/compare/v2.2.0...v2.2.1) (2023-11-04)


### Bug Fixes

* update dependencies ([bac8ae4](https://github.com/homebridge/camera-utils/commit/bac8ae4ab474e08c432dffb40e7d70f71e8d0cb9))

## [2.2.0](https://github.com/homebridge/camera-utils/compare/v2.1.2...v2.2.0) (2022-08-01)


### Features

* support opus codec for return audio transcoder ([d33ee25](https://github.com/homebridge/camera-utils/commit/d33ee257ea6a3185652250c12992ee2270e4f273))


### Bug Fixes

* update dependencies ([f212b6c](https://github.com/homebridge/camera-utils/commit/f212b6ce12ce13fb1de9a6ef9e20df28ac7b37e1))

### [2.1.2](https://github.com/homebridge/camera-utils/compare/v2.1.1...v2.1.2) (2022-06-12)


### Bug Fixes

* update dependencies ([3fb3ba8](https://github.com/homebridge/camera-utils/commit/3fb3ba818bc3292b7e528567339e0a2ce814e8e0))

### [2.1.1](https://github.com/homebridge/camera-utils/compare/v2.1.0...v2.1.1) (2022-05-28)


### Bug Fixes

* update ffmpeg and other dependencies ([93788c3](https://github.com/homebridge/camera-utils/commit/93788c3b17c57b902f9baf35f9372803fdceb57d))

## [2.1.0](https://github.com/homebridge/camera-utils/compare/v2.0.4...v2.1.0) (2022-02-14)


### Features

* **ReturnAudioTranscoder:** allow return rtp splitter to be passed in ([4f4cbc2](https://github.com/homebridge/camera-utils/commit/4f4cbc2ea99717f815c7bdd1d2d0de17bc338fa3))

### [2.0.4](https://github.com/homebridge/camera-utils/compare/v2.0.3...v2.0.4) (2021-08-06)


### Bug Fixes

* **RtpSplitter:** do not send on closed socket ([1bcc667](https://github.com/homebridge/camera-utils/commit/1bcc66774d67f1fcd2f3c97f38e5c69bfc22a7fb))
* update dependencies ([ea54582](https://github.com/homebridge/camera-utils/commit/ea545827e08d4965290ffb18d5c245fcf041894a))

### [2.0.3](https://github.com/homebridge/camera-utils/compare/v2.0.2...v2.0.3) (2021-07-17)


### Bug Fixes

* update deps and remove homebridge dependency ([72d2dd4](https://github.com/homebridge/camera-utils/commit/72d2dd4bbe617f0fa6a5b050b9aa43d4431ac570))

### [2.0.2](https://github.com/homebridge/camera-utils/compare/v2.0.1...v2.0.2) (2021-05-17)


### Bug Fixes

* update dependencies ([7003196](https://github.com/homebridge/camera-utils/commit/7003196960294fb94370527ea11d5509d7dc1b46))

### [2.0.1](https://github.com/homebridge/camera-utils/compare/v2.0.0...v2.0.1) (2021-05-02)


### Bug Fixes

* update dependencies ([4c359a7](https://github.com/homebridge/camera-utils/commit/4c359a75d5ce4f0b9177c86e902610d6b8de4517))

## [2.0.0](https://github.com/homebridge/camera-utils/compare/v1.4.0...v2.0.0) (2021-04-02)


### ⚠ BREAKING CHANGES

* `reservePorts` previously only reserved ports using tcp.  This was not a correct approach because ffmpeg uses udp to bind to the ports and tcp may be available on ports that are already bound for udp.  `reservePorts` will now use udp by default, but supports tcp if you pass `type: 'tcp'` in the options object.

### Bug Fixes

* reserve udp ports using pick-port ([3e6e1f4](https://github.com/homebridge/camera-utils/commit/3e6e1f4d1ca5238acb419a3bb268e381f6c640e1))
* update dependencies ([3a99b37](https://github.com/homebridge/camera-utils/commit/3a99b37f70c4c8e0ec0022e25e0a1ec25c4276ac))

## [1.4.0](https://github.com/homebridge/camera-utils/compare/v1.2.0...v1.4.0) (2021-02-20)


### Features

* public `onMessage` on `RtpSplitter` ([75c869c](https://github.com/homebridge/camera-utils/commit/75c869cec7cc84221d7c6395348a2a827e6dcc3f))


### Bug Fixes

* remove SIGINT listener ([1cd4e1f](https://github.com/homebridge/camera-utils/commit/1cd4e1f063642b71d7a34523c1c3b94c99a953c4))
* update dependencies ([780b8da](https://github.com/homebridge/camera-utils/commit/780b8da4b4dfbebf786cbdba95c19587062623f0))

## [1.3.0](https://github.com/homebridge/camera-utils/compare/v1.2.0...v1.3.0) (2020-09-19)


### Features

* public `onMessage` on `RtpSplitter` ([e1dc603](https://github.com/homebridge/camera-utils/commit/e1dc6032253202987fcb619de40da6926ef2eb38))

## 1.2.0 (2020-09-07)


### Features

* ports, rtp, srtp, ffmpeg and return audio utils ([018e772](https://github.com/homebridge/camera-utils/commit/018e772448d7a1b5fd6358da2d24a89f780c3d36))
