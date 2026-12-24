<template>
  <q-page class="ah-page column q-gutter-y-md" style="max-width: 880px">
    <div class="ah-page-head" style="margin-bottom: 8px"><div><h1>Permission requests</h1><p>Steps the assistant wants to take that need your OK first.</p></div></div>
    <approval-card v-for="a in state.approvals" :key="a.id" :approval="a" show-chat />
    <div v-if="!state.approvals.length" class="column items-center text-muted text-center q-pa-xl">
      <div class="ah-icon-chip q-mb-md" style="width: 56px; height: 56px; border-radius: 18px"><q-icon name="task_alt" size="28px" /></div>
      <div class="text-body1 text-weight-medium">You're all caught up</div>
      <div class="text-caption">Nothing is waiting for your approval.</div>
    </div>
  </q-page>
</template>

<script setup>
import { state } from '../store.js'
import ApprovalCard from './ApprovalCard.vue'
</script>
