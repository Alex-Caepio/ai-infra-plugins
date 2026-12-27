"""Offline multilingual E5 inference. No hub client or remote model code."""
import hashlib
from pathlib import Path


REVISION = "614241f622f53c4eeff9890bdc4f31cfecc418b3"
MODEL = "intfloat/multilingual-e5-small"
MODEL_ID = f"{MODEL}@{REVISION[:12]}/qint8-mean-v1"
DIMENSIONS = 384
FILES = {
    "model.onnx": ("onnx/model_qint8_avx512_vnni.onnx",
                   "dd476dd0c2514e9b9be83aeb3853fac0763e0bdf4a71645407587d77c48a2d88"),
    "tokenizer.json": ("tokenizer.json",
                       "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39"),
}


def verify(directory):
    for filename, (_, expected) in FILES.items():
        path = Path(directory) / filename
        if not path.is_file() or path.is_symlink():
            raise ValueError("Локальная модель E5 не установлена. Запустите lab/install_embeddings.py.")
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                raise ValueError("Файлы модели E5 не прошли проверку. Переустановите модель.")


class Embeddings:
    def __init__(self, directory):
        self.directory = Path(directory)
        self.session = None

    def _load(self):
        from knowledge_base import KnowledgeError
        try:
            verify(self.directory)
        except ValueError as exc:
            raise KnowledgeError(str(exc)) from exc
        try:
            import onnxruntime as rt
            from tokenizers import Tokenizer
        except ImportError:
            raise KnowledgeError("Установите пакеты из lab/knowledge.lock в окружение LangGraph Lab.") from None
        rt.disable_telemetry_events()
        options = rt.SessionOptions()
        options.intra_op_num_threads = 3
        options.inter_op_num_threads = 1
        self.tokenizer = Tokenizer.from_file(str(self.directory / "tokenizer.json"))
        self.tokenizer.enable_truncation(max_length=512)
        self.tokenizer.enable_padding(pad_id=self.tokenizer.token_to_id("<pad>"), pad_token="<pad>")
        self.session = rt.InferenceSession(str(self.directory / "model.onnx"), options,
                                           providers=["CPUExecutionProvider"])

    def __call__(self, texts, *, query):
        if self.session is None:
            self._load()
        import numpy as np
        prefix = "query: " if query else "passage: "
        batch = self.tokenizer.encode_batch([prefix + text for text in texts])
        mask = np.array([s.attention_mask for s in batch], dtype=np.int64)
        hidden, = self.session.run(["last_hidden_state"], {
            "input_ids": np.array([s.ids for s in batch], dtype=np.int64),
            "attention_mask": mask,
            "token_type_ids": np.zeros_like(mask),
        })
        # E5 mean pooling excludes the padding that was added for this batch.
        vectors = (hidden * mask[:, :, None]).sum(axis=1) / mask.sum(axis=1, keepdims=True)
        norms = np.linalg.norm(vectors, axis=1, keepdims=True)
        if vectors.shape != (len(texts), DIMENSIONS) or not np.isfinite(norms).all() or (norms == 0).any():
            raise ValueError("Модель вернула недопустимые эмбеддинги.")
        return (vectors / norms).tolist()
