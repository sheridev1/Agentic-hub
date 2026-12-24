<template>
  <div class="ah-alert is-warn row items-center no-wrap q-gutter-x-sm q-mb-lg">
    <q-icon name="link_off" size="18px" />
    <div class="col">Jira is not connected, so ticket details may be out of date.</div>
    <q-btn flat dense no-caps label="How to connect" @click="open = true" />
    <q-dialog v-model="open">
      <q-card style="width: 100%; max-width: 460px">
        <q-card-section class="text-subtitle1 text-weight-bold">Connect Jira</q-card-section>
        <q-card-section class="q-pt-none text-body2">
          <ol class="q-pl-md q-my-none">
            <li class="q-mb-sm">Create an API token in your <a href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank" rel="noopener">Atlassian account</a>.</li>
            <li class="q-mb-sm">On the computer that runs Agent Hub, add it to the file <code>.env</code> as <code>JIRA_API_TOKEN=your token</code>.</li>
            <li>Restart Agent Hub.</li>
          </ol>
        </q-card-section>
        <q-card-actions align="right"><q-btn v-close-popup flat no-caps color="primary" label="Done" /></q-card-actions>
      </q-card>
    </q-dialog>
  </div>
</template>

<script setup>
import { ref } from 'vue'
const open = ref(false)
</script>
