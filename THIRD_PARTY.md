# Third-party components

This source snapshot does not contain node_modules, FFmpeg executables or
AI model weights. See package-lock.json for exact dependency versions.

- [eufy-security-client](https://github.com/bropat/eufy-security-client)
  3.7.2: MIT. The original notice is in [patches/LICENSE.eufy-security-client](patches/LICENSE.eufy-security-client).
  Local patch: camera database parsing, timing fallback, command channel and stream startup.
- [hls.js](https://github.com/video-dev/hls.js) and
  [Transformers.js](https://github.com/huggingface/transformers.js): Apache-2.0.
- [ffmpeg-static](https://github.com/eugeneware/ffmpeg-static): GPL-3.0-or-later.
  The executable is fetched at installation. Check the actual binary and
  [FFmpeg licensing guidance](https://ffmpeg.org/legal.html) before redistribution.
- Optional models: [RT-DETR](https://huggingface.co/onnx-community/rtdetr_v2_r18vd-ONNX)
  and [DETR](https://huggingface.co/Xenova/detr-resnet-50). Check each model card
  for its terms before redistributing weights.

Eufy and Anker names identify compatible hardware only. No affiliation or
endorsement is implied. Review the vendor terms applicable to your account.

The [Eufymea licence](LICENSE) applies to Eufymea's original code.
Third-party components retain their respective licences and notices.
