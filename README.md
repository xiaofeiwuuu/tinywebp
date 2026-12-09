# tinywebp

浏览器和 Node 通用的图片压缩库，目标是「视觉无损」：体积大幅减小，肉眼看不出差别。
同一套 API、同一批 WASM 编码器，两端输出一致。

- **PNG**：调色板量化（自研，MIT）+ oxipng，效果与 pngquant / TinyPNG 同类
- **JPEG**：MozJPEG
- **WebP**：libwebp，支持有损和无损
- **自动画质**：按 SSIM 目标二分搜索质量参数，而不是固定 `quality=80`
- **不阻塞**：内置 Worker 池（浏览器 Web Worker / Node `worker_threads`），支持超时和取消

## 安装

```bash
pnpm add tinywebp
# 或直接用 git 仓库（安装时自动构建）
pnpm add git+https://github.com/xiaofeiwuuu/tinywebp.git
```

要求 Node ≥ 20.6，仅提供 ESM。

## 使用

```ts
import { compress } from 'tinywebp';

const result = await compress(input); // Uint8Array | ArrayBuffer | Blob
result.data; // Uint8Array，压缩后的字节
result.ratio; // 压缩后 / 原始
```

### Node

```ts
import { readFile, writeFile } from 'node:fs/promises';
import { compress } from 'tinywebp';

const result = await compress(await readFile('in.png'), { format: 'webp' });
await writeFile(`out.${result.extension}`, result.data);
```

服务端请使用 Worker 池。压缩是 CPU 密集型任务，直接调用 `compress` 会阻塞事件循环：

```ts
import { createWorkerPool } from 'tinywebp/worker';

const pool = createWorkerPool({ timeoutMs: 10_000 }); // 进程内创建一次，重复使用

const result = await pool.compress(uploadedBytes, { maxWidth: 1920, maxPixels: 25_000_000 });
```

### 浏览器

```ts
import { toBlob } from 'tinywebp';
import { createWorkerPool } from 'tinywebp/worker';

const pool = createWorkerPool();

const result = await pool.compress(file); // File 就是 Blob
const blob = toBlob(result); // 带正确的 MIME 类型，可用于预览、下载或上传
```

`toBlob` 在 Node 中同样可用。不要自己写 `new Blob([result.data])`：运行没问题，但在新版 TypeScript 下通不过类型检查。

已在 Vite 8 下验证开发模式和生产构建，无需任何配置。较旧的 Vite 如果在打包 Worker 时报代码分割相关的错误，
可在配置里加上 `worker: { format: 'es' }`（旧版本未逐一验证）。

完整示例见 [`examples/browser`](examples/browser)（`pnpm install --ignore-workspace && pnpm dev`）。

## 选项

| 选项         | 默认值            | 说明                                                                                                                                             |
| ------------ | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `format`     | `'auto'`          | `'auto'` 保持原格式，或 `'png'` / `'jpeg'` / `'webp'`                                                                                            |
| `quality`    | `'auto'`          | JPEG / WebP 质量。`'auto'` 按 `targetSsim` 搜索；`1`–`100` 则固定使用                                                                            |
| `targetSsim` | `0.97`            | 自动搜索要达到的 SSIM（0–1），越高越保真、文件越大。长边超过约 4500 px 的大图按缩小后的观感评估                                                  |
| `lossless`   | `false`           | 像素级无损，仅 PNG / WebP                                                                                                                        |
| `colors`     | 256（带安全回退） | PNG 调色板大小（2–256）。不传时若量化明显损伤画质会自动改用无损；显式传值则不做该检查、直接量化                                                  |
| `dither`     | `false`           | PNG 误差扩散抖动。256 色下开启会让文件更大、保真度更低；颜色数很少或出现渐变色带时再开启                                                         |
| `maxWidth`   | 不限制            | 等比缩小到该宽度以内，不会放大                                                                                                                   |
| `maxHeight`  | 不限制            | 等比缩小到该高度以内，不会放大                                                                                                                   |
| `background` | `[255, 255, 255]` | 输出 JPEG 时垫在透明像素下面的颜色                                                                                                               |
| `maxPixels`  | `40_000_000`      | 超过该像素数的图片在解码前被拒绝（防解压炸弹）                                                                                                   |
| `effort`     | `'balanced'`      | 编码器的速度档位。`'fast'`：JPEG 快约 25%、大约 4%，WebP 快约一倍，PNG 快约 20%；`'best'`：再小 2–4%，慢 20–40%（PNG 约 2.5 倍）。不影响画质目标 |
| `signal`     | —                 | `AbortSignal`。直接调用时在阶段之间生效；在 Worker 池中会立即终止 Worker                                                                         |

`createWorkerPool({ size, timeoutMs, maxQueue })`：`size` 是最大 Worker 数（Node 默认为空闲核数、最多 4；浏览器默认 2），
`timeoutMs` 是单张图片的时间上限（毫秒，从 Worker 开始处理算起），超时后终止并替换该 Worker；不传或传 `Infinity` 表示不限时。
`maxQueue` 是允许排队等待的图片数：每张排队的图片都占着一份输入的副本，批量提交大量图片时不设上限会占用大量内存。
队列满时 `pool.compress()` 以 `QUEUE_FULL` 拒绝（此时不会复制输入），调用方可以稍后重试；默认不限制。
调用 `pool.compress()` 时输入和选项都会被立即复制，返回后可以马上复用自己的缓冲区和数组。直接调用 `compress()` 不复制输入，
在返回的 Promise 结束之前不要修改它。

## 返回值

```ts
interface CompressResult {
  data: Uint8Array;
  format: 'png' | 'jpeg' | 'webp';
  mimeType: string;
  extension: string; // 'png' | 'jpg' | 'webp'
  width: number; // 显示尺寸（已应用 EXIF 方向）
  height: number;
  originalFormat: 'png' | 'jpeg' | 'webp';
  originalSize: number;
  size: number;
  ratio: number; // size / originalSize
  optimized: boolean; // false 表示压不动，原样返回了输入
  quality?: number; // 实际使用的 JPEG / WebP 质量
  lossless: boolean; // 输出是否与（缩放后的）源图逐像素一致；16 位 PNG 被降到 8 位时为 false
  searchScore?: number; // 自动质量搜索对所选质量测得的保真度，见下
  warnings: readonly CompressWarning[]; // 结果未完全满足要求时的原因，正常为 []
}

type CompressWarning = 'TARGET_NOT_REACHED' | 'BIT_DEPTH_REDUCED' | 'ORIGINAL_RETURNED';
```

`warnings` 描述的是**最终返回的那个文件**，而不是被丢弃的候选结果：

| 警告                 | 含义                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `TARGET_NOT_REACHED` | 搜索范围（质量 60–95）内没有任何一档的得分达到 `targetSsim`。返回的是得分最接近目标的那一档，通常是 95；得分随质量几乎不变的图片可能是更低的一档 |
| `BIT_DEPTH_REDUCED`  | 16 位 PNG 被降到了每通道 8 位                                                                                                                    |
| `ORIGINAL_RETURNED`  | 重新编码没有变小，原样返回了输入。此时显式指定的 `quality` / `colors` 未生效，文件原有的元数据也保留着。只会单独出现                             |

`searchScore` 是搜索过程中的**试压得分**，不是对成品的实测：大图只在抽样区块上计算，使用试压的编码参数，
并且是“亮度 SSIM 与色差”的综合分，不是纯 SSIM。只有返回的是按自动质量编码的 JPEG / WebP 时才有；
固定 `quality`、无损、PNG 输出以及原样返回输入时都没有这个字段。

```ts
const result = await compress(file);
if (result.warnings.includes('TARGET_NOT_REACHED')) {
  // 这张图压不到目标画质：可以保留原图，或改用无损
}
```

另有 `probe(input)`：只读文件头，返回 `{ format, width, height, animated }`，不解码像素。

## 错误

所有主动抛出的错误都是 `TinyWebpError`，按 `error.code` 判断：

| code                    | 含义                                                               |
| ----------------------- | ------------------------------------------------------------------ |
| `UNSUPPORTED_FORMAT`    | 不是 PNG / JPEG / WebP，或是不支持的 CMYK（四通道）JPEG            |
| `UNSUPPORTED_ANIMATION` | 动图（APNG、动态 WebP）                                            |
| `INVALID_IMAGE`         | 文件损坏或被截断                                                   |
| `INVALID_OPTIONS`       | 选项不合法                                                         |
| `IMAGE_TOO_LARGE`       | 超过 `maxPixels`，或边长超过编码器的上限（WebP 16383、JPEG 65500） |
| `CODEC_LOAD_FAILED`     | 编解码器（WASM）加载失败，例如网络中断；下次调用会重新加载         |
| `ENCODE_FAILED`         | 编码器内部出错                                                     |
| `TIMEOUT`               | 超过 Worker 池的 `timeoutMs`                                       |
| `QUEUE_FULL`            | Worker 池的等待队列已达到 `maxQueue`                               |
| `ABORTED`               | 被 `signal` 取消，或 Worker 池已终止                               |
| `WORKER_ERROR`          | Worker 崩溃                                                        |

## 行为说明与已知限制

- **元数据**：重新编码的输出不带任何元数据（EXIF、ICC、XMP、文本注释）。EXIF 方向（JPEG 和 PNG 的 `eXIf`）
  会先应用到像素上，图片不会转向。有两种情况文件中原有的元数据会保留：`lossless: true` 且不改格式、不缩放的 PNG
  （直接对原文件做无损重压）；以及压不小时原样返回的输入。
  ICC 色彩配置不做转换：广色域（如 Display P3）图片压缩后颜色会按 sRGB 解释，可能略有偏差。
- **压不小就返回原图，且优先于显式参数**：同格式、未缩放且结果不比原文件小时，返回原始字节，`optimized` 为 `false`，
  `warnings` 为 `['ORIGINAL_RETURNED']`。“不让文件变大”优先于 `quality` 和 `colors`：例如对一张 4 色 PNG 指定 `colors: 2`，
  如果量化后的文件没有更小，返回的仍是 4 色原图。需要强制应用参数时，可以换一种输出格式或加上缩放。
- **画质评估**：分数取“亮度 SSIM”和“整体色差”中较低的一个；带透明度的图片分别垫在黑底和白底上评估，取较差的结果。色差项只衡量大面积偏色、褪色和调色板误差，不衡量色度抽样造成的边缘细微溢色。自动搜索的质量不低于 60。
- **抽样评估**：超过 150 万像素的图片只抽取均匀分布的若干区块来搜索质量，细节集中在少数区域的大图，实际画质可能低于目标。
- **不支持**：动图、GIF、AVIF、HEIC，以及印刷用的 CMYK JPEG。16 位 PNG 只有在 `lossless: true`、不改格式、不缩放时保持 16 位，其余情况按 8 位处理。
- 仅提供 ESM；CommonJS 项目需要 Node ≥ 22.12 的 `require(esm)` 或动态 `import()`。

## 实测数据

Apple M2、Node 22、默认参数，与 TinyPNG 接口及常用命令行工具对比。PSNR / SSIM 相对原图计算，越高越接近原图。

**24 张相机原图**（JPEG，6000×4000，质量 99，共 245 MB）

| 工具                      | 总体积  | 占原图 | PSNR  | SSIM   |
| ------------------------- | ------- | ------ | ----- | ------ |
| tinywebp                  | 23.4 MB | 9.5%   | 39.15 | 0.9709 |
| tinywebp → WebP           | 22.6 MB | 9.2%   | 39.62 | 0.9728 |
| TinyPNG                   | 25.5 MB | 10.4%  | 38.79 | 0.9733 |
| ImageMagick `-quality 80` | 48.6 MB | 19.8%  | 41.13 | 0.9809 |
| cwebp `-q 80`             | 23.2 MB | 9.4%   | 39.79 | 0.9732 |

**9 张已压缩过的小 JPEG**（约 828×470，质量 76）

| 工具                      | 占原图 | PSNR  | SSIM   |
| ------------------------- | ------ | ----- | ------ |
| tinywebp                  | 86.4%  | 40.98 | 0.9909 |
| TinyPNG                   | 86.8%  | 39.87 | 0.9892 |
| ImageMagick `-quality 80` | 103.4% | 45.05 | 0.9960 |

**3 张插画 PNG**（共 1.84 MB）

| 工具             | 总体积 | 占原图 | PSNR  | SSIM   |
| ---------------- | ------ | ------ | ----- | ------ |
| tinywebp         | 564 KB | 30.6%  | 36.23 | 0.9760 |
| tinywebp → WebP  | 213 KB | 11.6%  | 38.90 | 0.9856 |
| TinyPNG          | 647 KB | 35.1%  | 36.26 | 0.9661 |
| pngquant `65-80` | 737 KB | 40.0%  | 35.01 | 0.9723 |

单线程耗时（默认档位）：

| 图片                       | 保持原格式 | 转 WebP |
| -------------------------- | ---------- | ------- |
| 相机原图 JPEG，2400 万像素 | 2.1 秒     | 3.0 秒  |
| JPEG 2276×1280             | 0.52 秒    | 1.05 秒 |
| 小 JPEG，约 40 万像素      | 0.22 秒    | 0.28 秒 |
| PNG，40–90 万像素          | 0.40 秒    | 0.38 秒 |

4 个 Worker 对这 36 张图各做三种输出（共 108 个任务）用时约 51 秒。样本量有限，仅供量级参考；
想要更保真可把 `targetSsim` 调到 `0.975`。

## 开发

```bash
pnpm install
pnpm check        # 类型检查 + ESLint + Prettier + 构建 + 测试
pnpm test         # 构建后运行测试（部分用例针对 dist 和真实 worker 线程）
pnpm test:browser # 用 Vite 打包后在无界面 Chrome 中运行（需要本机装有 Chrome，或设置 CHROME_PATH）
pnpm format       # 按 Prettier 格式化
```

发布：修改 `package.json` 的 `version` 并推送到 `main`。CI 先在 Node 20 / 22 上跑 `pnpm check`，并在无界面 Chrome 里跑浏览器测试，
通过后若该版本号在 npm 上还不存在，就自动发布并打上 `v<version>` 标签（需要仓库密钥 `NPM_TOKEN`）。

目录结构：

```
src/core/      与环境无关的全部逻辑（流程、量化、SSIM、Worker 池）
src/node/      Node 适配：从磁盘加载 WASM、worker_threads
src/browser/   浏览器适配：由打包器处理 WASM、Web Worker
test/          Vitest 用例
examples/      浏览器示例页面
```

## 许可证

MIT。依赖的编码器来自 [jSquash](https://github.com/jamsinclair/jSquash)（Apache-2.0），
PNG 量化为自研实现，不包含 GPL 代码，可用于闭源和商业项目。
