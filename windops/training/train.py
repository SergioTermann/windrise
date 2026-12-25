"""Train Windrise answer adapters and export a merged Hugging Face model."""

import argparse
import hashlib
import json
import math
from pathlib import Path

import torch
from datasets import Dataset
from peft import LoraConfig, PeftModel
from transformers import AutoModelForCausalLM, AutoTokenizer, set_seed
from trl import DPOConfig, DPOTrainer, SFTConfig, SFTTrainer
from trl.data_utils import apply_chat_template


def file_digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def adapter_digest(path):
    return {
        name: file_digest(path / name)
        for name in ("adapter_config.json", "adapter_model.safetensors")
    }


def read_run(path, stage):
    run = json.loads((path / "windrise-run.json").read_text(encoding="utf-8"))
    if run["stage"] != stage or run["adapter"] != adapter_digest(path):
        raise ValueError(f"Invalid {stage} adapter or run metadata in {path}")
    return run


def load_data(path, tokenizer, stage, max_length):
    if not path.is_file():
        raise ValueError(f"Missing dataset: {path}")
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        example = json.loads(line)
        answers = ("completion",) if stage == "sft" else ("chosen", "rejected")
        row = {key: example[key] for key in ("prompt", *answers)}
        if stage == "sft":
            prefix = tokenizer.apply_chat_template(row["prompt"], add_generation_prompt=True)
            full = tokenizer.apply_chat_template(row["prompt"] + row["completion"])
            if full[:len(prefix)] != prefix:
                raise ValueError(f"{example['id']}: the chat template changed the tokenized prompt")
            if len(full) <= len(prefix):
                raise ValueError(f"{example['id']}: missing completion tokens")
            lengths = [len(full)]
        else:
            rendered = apply_chat_template(row, tokenizer)
            tokens = DPOTrainer.tokenize_row(rendered, tokenizer, add_special_tokens=False)
            lengths = [
                len(tokens["prompt_input_ids"]) + len(tokens[f"{key}_input_ids"])
                for key in answers
            ]
            if tokens["chosen_input_ids"] == tokens["rejected_input_ids"]:
                raise ValueError(f"{example['id']}: preference answers tokenize identically")
        if max(lengths) > max_length:
            raise ValueError(f"{example['id']}: {max(lengths)} tokens exceeds --max-length {max_length}")
        rows.append(row)
    return Dataset.from_list(rows) if rows else None


def load_model(base, revision, dtype):
    return AutoModelForCausalLM.from_pretrained(base, revision=revision, dtype=dtype)


def merge_adapter(model, path):
    return PeftModel.from_pretrained(model, path).merge_and_unload(safe_merge=True)


def train(args):
    set_seed(args.seed)
    if args.output.exists():
        raise ValueError(f"Output already exists: {args.output}")
    if args.stage == "sft":
        base_path = Path(args.base_model).expanduser()
        base = str(base_path.resolve()) if base_path.exists() else args.base_model
        revision = args.revision
        dtype = args.dtype
        sft_digest = None
        tokenizer = AutoTokenizer.from_pretrained(base, revision=revision)
    else:
        sft = read_run(args.sft_adapter, "sft")
        base, revision, dtype = sft["base_model"], sft["revision"], sft["dtype"]
        sft_digest = sft["adapter"]
        tokenizer = AutoTokenizer.from_pretrained(args.sft_adapter)
    if not tokenizer.chat_template or tokenizer.eos_token_id is None:
        raise ValueError("The base model needs a chat template and EOS token")
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token = tokenizer.eos_token

    train_path = args.dataset / f"{args.stage}-train.jsonl"
    eval_path = args.dataset / f"{args.stage}-validation.jsonl"
    train_data = load_data(train_path, tokenizer, args.stage, args.max_length)
    if train_data is None:
        raise ValueError(f"No reviewed training examples in {train_path}")
    eval_data = load_data(eval_path, tokenizer, args.stage, args.max_length)
    if eval_data is None:
        print(f"No validation examples in {eval_path}", flush=True)

    model = load_model(base, revision, dtype)
    revision = model.config._commit_hash or revision
    context_limit = getattr(model.config, "max_position_embeddings", None)
    if context_limit and args.max_length > context_limit:
        raise ValueError(f"--max-length exceeds the model's {context_limit}-token context")
    if args.stage == "dpo":
        # The fresh adapter starts at the SFT policy. TRL disables it during reference passes.
        model = merge_adapter(model, args.sft_adapter)
    model.config.use_cache = False
    adapter = LoraConfig(
        task_type="CAUSAL_LM",
        target_modules="all-linear",
        r=args.rank,
        lora_alpha=2 * args.rank,
    )
    common = {
        "output_dir": str(args.output),
        "learning_rate": args.learning_rate,
        "num_train_epochs": args.epochs,
        "max_steps": args.max_steps,
        "max_length": args.max_length,
        "per_device_train_batch_size": args.batch_size,
        "per_device_eval_batch_size": args.batch_size,
        "gradient_accumulation_steps": args.gradient_accumulation,
        "gradient_checkpointing": args.gradient_checkpointing,
        "gradient_checkpointing_kwargs": {"use_reentrant": False},
        "use_cpu": args.cpu,
        "logging_steps": 10,
        "save_strategy": "epoch",
        "save_total_limit": 2,
        "report_to": "none",
        "seed": args.seed,
    }
    trainer_inputs = {
        "model": model,
        "processing_class": tokenizer,
        "train_dataset": train_data,
        "eval_dataset": eval_data,
        "peft_config": adapter,
    }
    args.output.mkdir(parents=True, exist_ok=False)
    if args.stage == "sft":
        trainer = SFTTrainer(args=SFTConfig(**common, completion_only_loss=True), **trainer_inputs)
    else:
        config = DPOConfig(
            **common, beta=args.beta, max_prompt_length=None, max_completion_length=None
        )
        trainer = DPOTrainer(args=config, **trainer_inputs)

    baseline = trainer.evaluate(metric_key_prefix="before") if eval_data is not None else None
    result = trainer.train()
    metrics = trainer.evaluate() if eval_data is not None else None
    trainer.save_model(str(args.output))
    tokenizer.save_pretrained(args.output)
    run = {
        "stage": args.stage,
        "base_model": base,
        "revision": revision,
        "dtype": dtype,
        "sft_adapter": sft_digest,
        "adapter": adapter_digest(args.output),
        "train_sha256": file_digest(train_path),
        "validation_sha256": file_digest(eval_path),
        "train_examples": len(train_data),
        "validation_examples": len(eval_data) if eval_data is not None else 0,
        "train_metrics": result.metrics,
        "before_metrics": baseline,
        "eval_metrics": metrics,
    }
    (args.output / "windrise-run.json").write_text(
        json.dumps(run, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )


def export_model(args):
    sft = read_run(args.sft_adapter, "sft")
    if args.dpo_adapter:
        dpo = read_run(args.dpo_adapter, "dpo")
        if dpo["sft_adapter"] != sft["adapter"]:
            raise ValueError("This DPO adapter was trained on a different SFT adapter")
    args.output.mkdir(parents=True, exist_ok=False)
    model = load_model(sft["base_model"], sft["revision"], sft["dtype"])
    model = merge_adapter(model, args.sft_adapter)
    if args.dpo_adapter:
        model = merge_adapter(model, args.dpo_adapter)
    model.save_pretrained(args.output)
    AutoTokenizer.from_pretrained(args.sft_adapter).save_pretrained(args.output)


def positive_int(value):
    number = int(value)
    if number <= 0:
        raise argparse.ArgumentTypeError("expected a positive integer")
    return number


def positive_float(value):
    number = float(value)
    if not math.isfinite(number) or number <= 0:
        raise argparse.ArgumentTypeError("expected a finite positive number")
    return number


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    stages = parser.add_subparsers(dest="stage", required=True)
    for stage, learning_rate in (("sft", 2e-4), ("dpo", 5e-5)):
        command = stages.add_parser(stage)
        command.add_argument("--dataset", type=Path, required=True)
        command.add_argument("--output", type=Path, required=True)
        command.add_argument("--max-length", type=positive_int, default=2048)
        command.add_argument("--batch-size", type=positive_int, default=1)
        command.add_argument("--gradient-accumulation", type=positive_int, default=8)
        command.add_argument("--rank", type=positive_int, default=16)
        command.add_argument("--epochs", type=positive_float, default=1)
        command.add_argument("--max-steps", type=positive_int, default=-1)
        command.add_argument("--learning-rate", type=positive_float, default=learning_rate)
        command.add_argument("--seed", type=int, default=42)
        command.add_argument("--cpu", action="store_true")
        command.add_argument("--gradient-checkpointing", action=argparse.BooleanOptionalAction, default=True)
        if stage == "sft":
            command.add_argument("--base-model", required=True)
            command.add_argument("--revision")
            command.add_argument("--dtype", choices=["auto", "float32", "bfloat16"], default="auto")
        else:
            command.add_argument("--sft-adapter", type=Path, required=True)
            command.add_argument("--beta", type=positive_float, default=0.1)
    export = stages.add_parser("export")
    export.add_argument("--sft-adapter", type=Path, required=True)
    export.add_argument("--dpo-adapter", type=Path)
    export.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.stage == "export":
        export_model(args)
    else:
        train(args)


if __name__ == "__main__":
    main()
