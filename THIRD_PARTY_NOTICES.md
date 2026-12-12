# Third-Party Notices

本项目打包并分发了以下开源组件（位于 `libs/` 目录），各自保留原有许可证：

| 组件 | 用途 | 许可证 |
| --- | --- | --- |
| [PaddleOCR.js](https://github.com/PaddlePaddle/PaddleOCR/tree/main/paddleocr-js)（@paddleocr/paddleocr-js v0.4.2） | 本地 OCR 引擎 SDK | Apache-2.0，© PaddlePaddle Authors |
| [PP-OCRv6 模型](https://paddle-model-ecology.bj.bcebos.com/)（det/rec ONNX 模型） | 本地文字检测与识别模型 | Apache-2.0，© PaddlePaddle Authors |
| [ONNX Runtime Web](https://github.com/microsoft/onnxruntime)（onnxruntime-web v1.22.0） | 本地 ONNX 模型推理运行时 | MIT，© Microsoft |
| [OpenCV.js](https://github.com/TechStark/opencv-js)（@techstark/opencv-js v4.10.0） | 图像预处理 | Apache-2.0，© OpenCV team |
| [js-yaml](https://github.com/nodeca/js-yaml)（v4.1.0） | 模型配置解析 | MIT，© Vitaly Puzrin |
| [clipper-lib](https://github.com/junmer/clipper-lib)（v6.4.2） | 文本框多边形裁剪计算 | Boost Software License，© Angus Johnson |

以上组件的完整许可证文本可从其各自仓库获取。本项目自身的代码（manifest、background、content、popup、offscreen、sandbox 等）以 MIT 许可证发布，见 [LICENSE](./LICENSE)。

翻译与云端识别服务由用户自行申请 API Key 调用，本插件不提供任何第三方服务或中转。
