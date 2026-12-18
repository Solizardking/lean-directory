import FoundraSpendQuota

open LeanSVM LeanSVM.Verify

namespace Foundra.SpendQuota

private theorem reserveQuotaStepCopy (quota authority : AccountView) (sequence amount : UInt64)
    (state : SvmState) :
    let base := AccountView.dataPtr quota
    reserveQuota quota authority sequence amount state =
      if state.readU64 base ≠ 1 then .err Err.uninitializedAccount state
      else if readPubkey state (base + authorityOffset) ≠ readPubkey state (AccountView.keyPtr authority)
        then .err Err.incorrectProgramId state
      else match reserve (state.readU64 (base + budgetOffset))
          (state.readU64 (base + perRequestOffset)) (state.readU64 (base + reservedOffset))
          (state.readU64 (base + sequenceOffset)) sequence amount state with
        | .ok values next =>
          .ok () ((next.writeU64 (base + reservedOffset) values.1).writeU64 (base + sequenceOffset) values.2)
        | .err code next => .err code next := by
  let keyPtr := quota + ABI.accDataOffset + authorityOffset
  have keyCheck := (pubkeyEq_ok_iff keyPtr (AccountView.keyPtr authority)
    (decide (readPubkey state keyPtr = readPubkey state (AccountView.keyPtr authority)))
    state state).mpr ⟨rfl, rfl⟩
  by_cases initialized : state.readU64 (quota + ABI.accDataOffset) = 1
  · by_cases key : readPubkey state keyPtr = readPubkey state (AccountView.keyPtr authority)
    · simp [reserveQuota, requireKeyEq, AccountView.readDataU64, AccountView.writeDataU64, rawLoadU64,
        rawStoreU64, Bind.bind, SolanaM.bind, SolanaM.require, SolanaM.pure, ← UInt64.add_assoc,
        AccountView.dataPtr, initialized,
        show pubkeyEq (quota + ABI.accDataOffset + authorityOffset) authority.keyPtr state = _ from keyCheck,
        key, show readPubkey state (quota + ABI.accDataOffset + authorityOffset) = _ from key]
      let base := quota + ABI.accDataOffset
      generalize reserve (state.readU64 (base + budgetOffset)) (state.readU64 (base + perRequestOffset))
        (state.readU64 (base + reservedOffset)) (state.readU64 (base + sequenceOffset)) sequence amount state = outcome
      cases outcome <;> rfl
    · simp [reserveQuota, requireKeyEq, AccountView.readDataU64, rawLoadU64, Bind.bind,
        SolanaM.bind, SolanaM.require, SolanaM.pure, SolanaM.fail, AccountView.dataPtr, initialized,
        show pubkeyEq (quota + ABI.accDataOffset + authorityOffset) authority.keyPtr state = _ from keyCheck,
        key, show readPubkey state (quota + ABI.accDataOffset + authorityOffset) ≠ _ from key]
  · simp [reserveQuota, AccountView.readDataU64, rawLoadU64, Bind.bind, SolanaM.bind,
      SolanaM.require, SolanaM.fail, AccountView.dataPtr, initialized]

end Foundra.SpendQuota


open LeanSVM LeanSVM.Verify in

theorem Foundra.SpendQuota.entrypoint_reserve_signed_by_stored_authority (input authority : Ptr)

    (state result : SvmState)

    (second : AccountView.nextCursor (Input.firstAccount input) state = .ok authority state)

    (initialized : state.readU64 (AccountView.dataPtr (Input.firstAccount input)) = 1)

    (accepted : SolanaM.runEntry (entrypoint input) state = (0, result)) :

    state.readU8 (authority + ABI.accIsSignerOffset) ≠ 0 ∧

      readPubkey state (AccountView.dataPtr (Input.firstAccount input) + authorityOffset) =

        readPubkey state (AccountView.keyPtr authority) := by
  obtain ⟨afterAuth, hAfterAuth⟩ : ∃ p, AccountView.nextCursor authority state = .ok p state :=
    ⟨_, AccountView.nextCursor_exact authority state⟩
  -- owner-check equation for pubkeyEq, used in both owner branches
  have hOwnerCheck : pubkeyEq (AccountView.ownerPtr (Input.firstAccount input))
      (afterAuth + 8 + state.readU64 afterAuth) state =
      .ok (decide (readPubkey state (AccountView.ownerPtr (Input.firstAccount input)) =
        readPubkey state (afterAuth + 8 + state.readU64 afterAuth))) state :=
    (pubkeyEq_ok_iff _ _ _ state state).mpr ⟨rfl, rfl⟩
  by_cases hCount : state.readU64 input = 2
  · have hParse : Input.parse2 input state = .ok (Input.firstAccount input, authority,
        ⟨afterAuth + 8, state.readU64 afterAuth⟩, afterAuth + 8 + state.readU64 afterAuth) state := by
      have hGe : (decide ((2 : UInt64) ≥ 2)) = true := rfl
      have hSkip : ∀ (p : Ptr), Input.skipAccounts p (2 - 2) state = .ok p state := by
        intro p
        have h0 : (2 : UInt64) - 2 = 0 := rfl
        rw [h0, Input.skipAccounts, dif_pos rfl]
        rfl
      simp only [Input.parse2, Input.numAccounts, rawLoadU64, Bind.bind, SolanaM.bind, Pure.pure,
        SolanaM.pure, SolanaM.require, SolanaM.fail, hCount, second, hAfterAuth, hSkip, hGe,
        decide_true, ↓reduceIte, SvmStep.ok.injEq, Prod.mk.injEq, and_true, true_and]
    by_cases hIxLen : state.readU64 afterAuth = 24
    · have hIxBeq : (state.readU64 afterAuth == 24) = true := beq_iff_eq.mpr hIxLen
      by_cases hNonDup0 : state.mem (Input.firstAccount input) = ABI.nonDupMarker
      · by_cases hNonDup1 : state.mem authority = ABI.nonDupMarker
        · by_cases hWritable : state.mem (Input.firstAccount input + ABI.accIsWritableOffset) = 0
          · -- FAIL: quota not writable → invalidAccountData
            exfalso
            have hComp : SolanaM.runEntry (entrypoint input) state =
                (Err.invalidAccountData, state) := by
              simp only [SolanaM.runEntry, entrypoint, Input.numAccounts, rawLoadU64, rawLoadU8,
                hParse, Bind.bind, SolanaM.bind, Pure.pure, SolanaM.pure, SolanaM.require, SolanaM.fail,
                AccountView.requireNonDup, AccountView.requireWritable, AccountView.isWritable,
                SvmState.readU8, hCount, hIxBeq, hNonDup0, hNonDup1, hWritable,
                beq_self_eq_true, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte]
            rw [hComp] at accepted
            have h0 : Err.invalidAccountData = 0 := congrArg Prod.fst accepted
            exact (by decide : Err.invalidAccountData ≠ 0) h0
          · by_cases hSigner : state.mem (authority + ABI.accIsSignerOffset) = 0
            · -- FAIL: authority not signer → missingRequiredSignature
              exfalso
              have hWritableB : (state.mem (Input.firstAccount input + ABI.accIsWritableOffset)
                  != 0) = true := by
                rw [bne_iff_ne]; exact hWritable
              have hComp : SolanaM.runEntry (entrypoint input) state =
                  (Err.missingRequiredSignature, state) := by
                simp only [SolanaM.runEntry, entrypoint, Input.numAccounts, rawLoadU64, rawLoadU8,
                  hParse, Bind.bind, SolanaM.bind, Pure.pure, SolanaM.pure, SolanaM.require, SolanaM.fail,
                  AccountView.requireNonDup, AccountView.requireWritable, AccountView.isWritable,
                  AccountView.requireSigner, AccountView.isSigner, SvmState.readU8, hCount, hIxBeq,
                  hNonDup0, hNonDup1, hWritableB, hSigner,
                  beq_self_eq_true, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte]
              rw [hComp] at accepted
              have h0 : Err.missingRequiredSignature = 0 := congrArg Prod.fst accepted
              exact (by decide : Err.missingRequiredSignature ≠ 0) h0
            · -- signer byte ≠ 0: conjunct 1 secured (as ≠)
              have hSignerNe : state.mem (authority + ABI.accIsSignerOffset) ≠ 0 := hSigner
              have hWritableB : (state.mem (Input.firstAccount input + ABI.accIsWritableOffset)
                  != 0) = true := by
                rw [bne_iff_ne]; exact hWritable
              have hSignerB : (state.mem (authority + ABI.accIsSignerOffset) != 0) = true := by
                rw [bne_iff_ne]; exact hSignerNe
              by_cases hOwner : readPubkey state (AccountView.ownerPtr (Input.firstAccount input)) =
                  readPubkey state (afterAuth + 8 + state.readU64 afterAuth)
              · by_cases hSize : state.readU64 (Input.firstAccount input + ABI.accDataLenOffset) = quotaSize
                · -- ALL CHECKS PASS: dispatch on operation
                  by_cases hOp1 : state.readU64 (afterAuth + 8) = 1
                  · -- initializeQuota branch: must fail (version already 1 / quota unsigned)
                    exfalso
                    have hComp : entrypoint input state =
                        initializeQuota (Input.firstAccount input) authority
                          (state.readU64 (afterAuth + 8 + 8)) (state.readU64 (afterAuth + 8 + 16)) state := by
                      simp only [entrypoint, Input.numAccounts, rawLoadU64, rawLoadU8, hParse, Bind.bind,
                        SolanaM.bind, Pure.pure, SolanaM.pure, SolanaM.require, SolanaM.fail,
                        AccountView.requireNonDup, AccountView.requireWritable, AccountView.isWritable,
                        AccountView.requireSigner, AccountView.isSigner, AccountView.dataLen,
                        requireKeyEq, SvmState.readU8, loadU64, hCount, hIxBeq, hNonDup0, hNonDup1,
                        hWritableB, hSignerB, hOwnerCheck, hOwner, hSize, hOp1,
                        beq_self_eq_true, decide_true, eq_self_iff_true, Bool.false_eq_true, ↓reduceIte, UInt64.add_zero]
                    have hRun : SolanaM.runEntry (entrypoint input) state =
                        SolanaM.runEntry (initializeQuota (Input.firstAccount input) authority
                          (state.readU64 (afterAuth + 8 + 8)) (state.readU64 (afterAuth + 8 + 16))) state := by
                      unfold SolanaM.runEntry
                      rw [hComp]
                    by_cases hQSigned : state.readU8 (Input.firstAccount input + ABI.accIsSignerOffset) = 0
                    · have hInit : SolanaM.runEntry (initializeQuota (Input.firstAccount input) authority
                          (state.readU64 (afterAuth + 8 + 8)) (state.readU64 (afterAuth + 8 + 16))) state =
                          (Err.missingRequiredSignature, state) := by
                        simp only [initializeQuota, AccountView.requireSigner, AccountView.isSigner,
                          AccountView.readDataU64, rawLoadU8, rawLoadU64, Bind.bind, Pure.pure, SolanaM.bind,
                          SolanaM.require, SolanaM.pure, SolanaM.fail, SolanaM.runEntry, hQSigned,
                          bne_self_eq_false, Bool.false_eq_true, ↓reduceIte]
                      rw [hRun, hInit] at accepted
                      have h0 : Err.missingRequiredSignature = 0 := congrArg Prod.fst accepted
                      exact (by decide : Err.missingRequiredSignature ≠ 0) h0
                    · have hVersion : state.readU64 (Input.firstAccount input + ABI.accDataOffset) = 1 :=
                        initialized
                      have hInit := initializeQuotaOnce (Input.firstAccount input) authority
                        (state.readU64 (afterAuth + 8 + 8)) (state.readU64 (afterAuth + 8 + 16)) state
                        hQSigned (by rw [hVersion]; decide)
                      rw [hRun, hInit] at accepted
                      have h0 : Err.accountAlreadyInitialized = 0 := congrArg Prod.fst accepted
                      exact (by decide : Err.accountAlreadyInitialized ≠ 0) h0
                  · by_cases hOp2 : state.readU64 (afterAuth + 8) = 2
                    · -- reserveQuota branch: extract the key equality
                      have hComp : entrypoint input state =
                          reserveQuota (Input.firstAccount input) authority
                            (state.readU64 (afterAuth + 8 + 8)) (state.readU64 (afterAuth + 8 + 16)) state := by
                        have h21 : ((2 : UInt64) == 1) = false := rfl
                        simp only [entrypoint, Input.numAccounts, rawLoadU64, rawLoadU8, hParse, Bind.bind,
                          SolanaM.bind, Pure.pure, SolanaM.pure, SolanaM.require, SolanaM.fail,
                          AccountView.requireNonDup, AccountView.requireWritable, AccountView.isWritable,
                          AccountView.requireSigner, AccountView.isSigner, AccountView.dataLen,
                          requireKeyEq, SvmState.readU8, loadU64, hCount, hIxBeq, hNonDup0, hNonDup1,
                          hWritableB, hSignerB, hOwnerCheck, hOwner, hSize, hOp2, h21,
                          beq_self_eq_true, decide_true, eq_self_iff_true, Bool.false_eq_true, ↓reduceIte, UInt64.add_zero]
                      have hRun : SolanaM.runEntry (entrypoint input) state =
                          SolanaM.runEntry (reserveQuota (Input.firstAccount input) authority
                            (state.readU64 (afterAuth + 8 + 8)) (state.readU64 (afterAuth + 8 + 16))) state := by
                        unfold SolanaM.runEntry
                        rw [hComp]
                      by_cases hKey : readPubkey state
                            (AccountView.dataPtr (Input.firstAccount input) + authorityOffset) =
                          readPubkey state (AccountView.keyPtr authority)
                      · exact ⟨hSignerNe, hKey⟩
                      · exfalso
                        have step := reserveQuotaStepCopy (Input.firstAccount input) authority
                          (state.readU64 (afterAuth + 8 + 8)) (state.readU64 (afterAuth + 8 + 16)) state
                        simp only [initialized, hKey, ne_eq, not_false_eq_true, ne_self_iff_false,
                          ↓reduceIte] at step
                        rw [hRun] at accepted
                        unfold SolanaM.runEntry at accepted
                        rw [step] at accepted
                        have h0 : Err.incorrectProgramId = 0 := congrArg Prod.fst accepted
                        exact (by decide : Err.incorrectProgramId ≠ 0) h0
                    · -- unknown operation → invalidInstructionData
                      exfalso
                      have hOp1Beq : (state.readU64 (afterAuth + 8) == 1) = false :=
                        beq_false_of_ne hOp1
                      have hOp2Beq : (state.readU64 (afterAuth + 8) == 2) = false :=
                        beq_false_of_ne hOp2
                      have hComp : SolanaM.runEntry (entrypoint input) state =
                          (Err.invalidInstructionData, state) := by
                        simp only [SolanaM.runEntry, entrypoint, Input.numAccounts, rawLoadU64, rawLoadU8,
                          hParse, Bind.bind, SolanaM.bind, Pure.pure, SolanaM.pure, SolanaM.require,
                          SolanaM.fail, AccountView.requireNonDup, AccountView.requireWritable,
                          AccountView.isWritable, AccountView.requireSigner, AccountView.isSigner,
                          AccountView.dataLen, requireKeyEq, SvmState.readU8, loadU64, hCount, hIxBeq,
                          hNonDup0, hNonDup1, hWritableB, hSignerB, hOwnerCheck, hOwner, hSize,
                          hOp1Beq, hOp2Beq,
                          beq_self_eq_true, decide_true, eq_self_iff_true, Bool.false_eq_true, ↓reduceIte, UInt64.add_zero]
                      rw [hComp] at accepted
                      have h0 : Err.invalidInstructionData = 0 := congrArg Prod.fst accepted
                      exact (by decide : Err.invalidInstructionData ≠ 0) h0
                · -- FAIL: data length ≠ quotaSize → invalidAccountData
                  exfalso
                  have hBeq : (state.readU64 (Input.firstAccount input + ABI.accDataLenOffset)
                      == quotaSize) = false := beq_false_of_ne hSize
                  have hComp : SolanaM.runEntry (entrypoint input) state =
                      (Err.invalidAccountData, state) := by
                    simp only [SolanaM.runEntry, entrypoint, Input.numAccounts, rawLoadU64, rawLoadU8,
                      hParse, Bind.bind, SolanaM.bind, Pure.pure, SolanaM.pure, SolanaM.require,
                      SolanaM.fail, AccountView.requireNonDup, AccountView.requireWritable,
                      AccountView.isWritable, AccountView.requireSigner, AccountView.isSigner,
                      AccountView.dataLen, requireKeyEq, SvmState.readU8, loadU64, hCount, hIxBeq,
                      hNonDup0, hNonDup1, hWritableB, hSignerB, hOwnerCheck, hOwner, hBeq,
                      beq_self_eq_true, decide_true, eq_self_iff_true, Bool.false_eq_true, ↓reduceIte, UInt64.add_zero]
                  rw [hComp] at accepted
                  have h0 : Err.invalidAccountData = 0 := congrArg Prod.fst accepted
                  exact (by decide : Err.invalidAccountData ≠ 0) h0
              · -- FAIL: owner key mismatch → illegalOwner
                exfalso
                have hDecide : (decide (readPubkey state (AccountView.ownerPtr (Input.firstAccount input)) =
                    readPubkey state (afterAuth + 8 + state.readU64 afterAuth))) = false := by
                  simp [hOwner]
                have hComp : SolanaM.runEntry (entrypoint input) state =
                    (Err.illegalOwner, state) := by
                  simp only [SolanaM.runEntry, entrypoint, Input.numAccounts, rawLoadU64, rawLoadU8,
                    hParse, Bind.bind, SolanaM.bind, Pure.pure, SolanaM.pure, SolanaM.require,
                    SolanaM.fail, AccountView.requireNonDup, AccountView.requireWritable,
                    AccountView.isWritable, AccountView.requireSigner, AccountView.isSigner,
                    requireKeyEq, SvmState.readU8, hCount, hIxBeq, hNonDup0, hNonDup1, hWritableB,
                    hSignerB, hOwnerCheck, hDecide,
                    beq_self_eq_true, Bool.false_eq_true, ↓reduceIte]
                rw [hComp] at accepted
                have h0 : Err.illegalOwner = 0 := congrArg Prod.fst accepted
                exact (by decide : Err.illegalOwner ≠ 0) h0
        · -- FAIL: authority is a duplicate stub → invalidAccountData
          exfalso
          have hBeq : (state.mem authority == ABI.nonDupMarker) = false := beq_false_of_ne hNonDup1
          have hComp : SolanaM.runEntry (entrypoint input) state =
              (Err.invalidAccountData, state) := by
            simp only [SolanaM.runEntry, entrypoint, Input.numAccounts, rawLoadU64, rawLoadU8,
              hParse, Bind.bind, SolanaM.bind, Pure.pure, SolanaM.pure, SolanaM.require, SolanaM.fail,
              AccountView.requireNonDup, SvmState.readU8, hCount, hIxBeq, hNonDup0, hBeq,
              beq_self_eq_true, Bool.false_eq_true, ↓reduceIte]
          rw [hComp] at accepted
          have h0 : Err.invalidAccountData = 0 := congrArg Prod.fst accepted
          exact (by decide : Err.invalidAccountData ≠ 0) h0
      · -- FAIL: quota is a duplicate stub → invalidAccountData
        exfalso
        have hBeq : (state.mem (Input.firstAccount input) == ABI.nonDupMarker) = false :=
          beq_false_of_ne hNonDup0
        have hComp : SolanaM.runEntry (entrypoint input) state =
            (Err.invalidAccountData, state) := by
          simp only [SolanaM.runEntry, entrypoint, Input.numAccounts, rawLoadU64, rawLoadU8,
            hParse, Bind.bind, SolanaM.bind, Pure.pure, SolanaM.pure, SolanaM.require, SolanaM.fail,
            AccountView.requireNonDup, SvmState.readU8, hCount, hIxBeq, hBeq,
            beq_self_eq_true, Bool.false_eq_true, ↓reduceIte]
        rw [hComp] at accepted
        have h0 : Err.invalidAccountData = 0 := congrArg Prod.fst accepted
        exact (by decide : Err.invalidAccountData ≠ 0) h0
    · -- FAIL: instruction data length ≠ 24 → invalidInstructionData
      exfalso
      have hBeq : (state.readU64 afterAuth == 24) = false := beq_false_of_ne hIxLen
      have hComp : SolanaM.runEntry (entrypoint input) state =
          (Err.invalidInstructionData, state) := by
        simp only [SolanaM.runEntry, entrypoint, Input.numAccounts, rawLoadU64, hParse, Bind.bind,
          SolanaM.bind, Pure.pure, SolanaM.pure, SolanaM.require, SolanaM.fail, hCount, hBeq,
          beq_self_eq_true, Bool.false_eq_true, ↓reduceIte]
      rw [hComp] at accepted
      have h0 : Err.invalidInstructionData = 0 := congrArg Prod.fst accepted
      exact (by decide : Err.invalidInstructionData ≠ 0) h0
  · -- FAIL: account count ≠ 2 → invalidArgument
    exfalso
    have hBeq : (state.readU64 input == 2) = false := beq_false_of_ne hCount
    have hComp : SolanaM.runEntry (entrypoint input) state = (Err.invalidArgument, state) := by
      simp only [SolanaM.runEntry, entrypoint, Input.numAccounts, rawLoadU64, Bind.bind, SolanaM.bind,
        Pure.pure, SolanaM.pure, SolanaM.require, SolanaM.fail, hBeq, Bool.false_eq_true, ↓reduceIte]
    rw [hComp] at accepted
    have h0 : Err.invalidArgument = 0 := congrArg Prod.fst accepted
    exact (by decide : Err.invalidArgument ≠ 0) h0
