import { TinyWebpError, toBlob, type CompressOptions, type CompressWarning } from 'tinywebp';
import { createWorkerPool } from 'tinywebp/worker';

// 页面内创建一次、重复使用。超时的图片会被终止，不会卡住后面的任务。
const pool = createWorkerPool({ timeoutMs: 60_000 });

const drop = document.querySelector<HTMLDivElement>('#drop')!;
const fileInput = document.querySelector<HTMLInputElement>('#file')!;
const formatSelect = document.querySelector<HTMLSelectElement>('#format')!;
const maxWidthInput = document.querySelector<HTMLInputElement>('#maxWidth')!;
const clearButton = document.querySelector<HTMLButtonElement>('#clear')!;
const rows = document.querySelector<HTMLTableSectionElement>('#rows')!;

/** 预览和下载用的对象 URL；不再需要时必须释放，否则压缩结果会一直占着内存。 */
const objectUrls: string[] = [];

const WARNING_TEXT: Record<CompressWarning, string> = {
  TARGET_NOT_REACHED: '未达到目标画质，已用最接近的质量',
  BIT_DEPTH_REDUCED: '16 位图片已降为 8 位',
  ORIGINAL_RETURNED: '已是最优，保留原图',
};

const formatSize = (bytes: number): string =>
  bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(1)} KB`
    : `${(bytes / 1024 / 1024).toFixed(2)} MB`;

function readOptions(): CompressOptions {
  const options: CompressOptions = { format: formatSelect.value as CompressOptions['format'] };
  if (maxWidthInput.value) options.maxWidth = Number(maxWidthInput.value);
  return options;
}

async function handle(file: File): Promise<void> {
  const row = rows.insertRow(0);
  const cells = Array.from({ length: 6 }, () => row.insertCell());
  cells[1].textContent = file.name;
  cells[2].textContent = formatSize(file.size);
  cells[3].textContent = '压缩中…';

  try {
    // File 就是 Blob，可以直接传入；压缩在 Worker 里进行，不阻塞页面。
    const result = await pool.compress(file, readOptions());
    const url = URL.createObjectURL(toBlob(result));
    objectUrls.push(url);

    const preview = document.createElement('img');
    preview.src = url;
    cells[0].append(preview);
    cells[3].textContent = `${formatSize(result.size)}（${result.width}×${result.height}）`;
    cells[4].textContent = result.optimized ? `${((1 - result.ratio) * 100).toFixed(1)}%` : '—';

    // warnings 说明结果在哪些方面没有完全满足要求，正常情况下是空数组。
    for (const warning of result.warnings) {
      const note = document.createElement('div');
      note.className = 'note';
      note.textContent = WARNING_TEXT[warning];
      cells[4].append(note);
    }

    const link = document.createElement('a');
    link.href = url;
    link.download = `${file.name.replace(/\.[^.]+$/, '')}.min.${result.extension}`;
    link.textContent = '下载';
    cells[5].append(link);
  } catch (error) {
    cells[3].className = 'error';
    cells[3].textContent =
      error instanceof TinyWebpError ? `${error.code}: ${error.message}` : String(error);
  }
}

function handleAll(files: FileList | null | undefined): void {
  for (const file of files ?? []) void handle(file);
}

function clear(): void {
  rows.replaceChildren();
  for (const url of objectUrls.splice(0)) URL.revokeObjectURL(url);
}

drop.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  handleAll(fileInput.files);
  fileInput.value = '';
});
drop.addEventListener('dragover', (event) => {
  event.preventDefault();
  drop.classList.add('over');
});
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (event) => {
  event.preventDefault();
  drop.classList.remove('over');
  handleAll(event.dataTransfer?.files);
});
clearButton.addEventListener('click', clear);
