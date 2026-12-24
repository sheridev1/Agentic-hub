import '@quasar/extras/material-icons/material-icons.css'
import '@quasar/extras/material-icons-outlined/material-icons-outlined.css'
import { Dialog, Notify, Quasar } from 'quasar'
import 'quasar/dist/quasar.css'
import { createApp } from 'vue'
import App from './App.vue'
import { look } from './store.js'
import './app.css'

const brand = { primary: '#0071e3', secondary: '#475569', accent: '#1f5fbf', positive: '#157347', negative: '#b42318', warning: '#b7791f', info: '#1f5fbf', dark: '#232325', 'dark-page': '#161617' }
createApp(App).use(Quasar, { plugins: { Notify, Dialog }, config: { dark: look(), brand, notify: { position: 'top', timeout: 3500 } } }).mount('#app')

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js')
