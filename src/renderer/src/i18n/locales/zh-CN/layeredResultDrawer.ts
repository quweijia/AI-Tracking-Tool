/** LayeredResultDrawer 文案（分层还原度明细抽屉） */
export default {
  title: '分层还原度明细',
  desc: '分层误差旁路判定：模块级超容差由模块层吸收（不扣分），元素级超容差计入上报。仅供参考，不计入问题清单与报告。',
  score: '还原度',
  absorbed: '模块吸收',
  reported: '元素上报',
  styleItems: '样式上报',
  noItems: '未发现超出容差的分层偏差',
  unnamed: '未命名图层',
  level_module: '模块级',
  level_element: '元素级',
  dim_position: '位置',
  dim_size: '尺寸',
  dim_style: '样式',
  verdict_absorbed: '已吸收',
  verdict_reported: '已上报',
  deviation: '偏差 {{delta}} px · 容差比 {{ratio}}×',
  itemCount: '共 {{count}} 条分层偏差',
  close: '关闭'
}
