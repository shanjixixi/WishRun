const button = document.querySelector('.terminal button')

if (navigator.clipboard?.writeText) {
  const commands = document.querySelector('.terminal code').textContent
  let timer
  button.hidden = false
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(commands)
      button.textContent = '已复制'
    } catch {
      button.textContent = '请手动复制'
    }
    clearTimeout(timer)
    timer = setTimeout(() => { button.textContent = '复制命令' }, 2400)
  })
}
