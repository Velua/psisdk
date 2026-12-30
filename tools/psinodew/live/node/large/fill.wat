(module
  (import "env" "kvPut" (func $put (param i32 i32 i32 i32 i32 i32) (result i64)))
  (memory (export "memory") 13)
  (func (export "psibase_alloc") (param i32) (result i32) (i32.const 2048))
  ;; The last four bytes of the single-u32 action argument are the batch.
  ;; Four distinguishable rows of 768 KiB in our own service database.
  (func (export "called") (param i64 i64 i64) (param $args i32) (param $size i32)
    (local $batch i32) (local $row i32)
    (if (i64.ne (local.get 0) (local.get 1)) (then unreachable))
    (if (i32.lt_u (local.get $size) (i32.const 4)) (then unreachable))
    (local.set $batch (i32.load (i32.sub (i32.add (local.get $args) (local.get $size)) (i32.const 4))))
    (i32.store (i32.const 0) (local.get $batch))
    (loop $more
      (i32.store (i32.const 4) (local.get $row))
      (memory.fill (i32.const 8192)
        (i32.add (i32.mul (i32.const 4) (local.get $batch)) (local.get $row))
        (i32.const 786432))
      (drop (call $put (i32.const 0) (i32.const 0) (i32.const 8)
                  (i32.const 8192) (i32.const 786432) (i32.const 0)))
      (local.set $row (i32.add (local.get $row) (i32.const 1)))
      (br_if $more (i32.lt_u (local.get $row) (i32.const 4))))))
