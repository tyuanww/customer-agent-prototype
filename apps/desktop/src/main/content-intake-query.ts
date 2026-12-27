import { hash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { characterUnigramBigramTerms, compactAlphanumeric, prepareBm25, type PreparedBm25 } from '@customer-agent/retrieval-core';
import { emptyIntakeQueryContext, isIntakeQueryConditionRequest, type IntakeQueryConditionRequest, type IntakeQueryView, type IntakeQueryRow, type IntakeQueryInvalidationEvent, type IntakeSearchOutcome, type IntakeSopCandidatesEvent } from '../shared/content-intake-query';
import { SopCandidateSearch, type OpenSopCandidate } from './sop-candidate-search';
import { loadIntakeAccess, loadIntakeVocabulary } from './content-intake-access';
import { ContentIntakeUsage, IntakeUsageError, type IntakeCatalog, type IntakeUsageSession } from './content-intake-usage';
import { conflictsWithPackaging, questionPackagingState } from './faq-packaging-applicability';

type FaqSnapshot = NonNullable<ReturnType<IntakeCatalog['read']>>;
type FaqQuestionEvidence = { documentIndex: number; terms: ReadonlySet<string>; wording: string };
type FaqIndex = Pick<FaqSnapshot, 'releaseId' | 'contextGeneration' | 'scopes'> & {
  inputs: {
    sourceId: string; entryId: string; title: string; questions: string[]; answer: string;
    addressed?: { title: string; words: string };
  }[];
  index: PreparedBm25;
  questions: ReadonlyMap<string, readonly FaqQuestionEvidence[]>;
  compactPrefixes: ReadonlySet<string>;
};
const faqQuestionPhrases = /我想(?:要|问(?:一下)?)?|请问|您好|你好|怎么(?:样|办(?:理)?)?|怎样|如何|是否|能不能|能否|可不可以|可以|(什么时候|有没有|是?多少|换成)|更换|替换|更改|修改|办理|商品|产品|问题|的|了|吗|呢|么/gu;
const faqQuestionWords = new Set([
  'a', 'an', 'and', 'are', 'at', 'be', 'can', 'change', 'could', 'do', 'does', 'for', 'from', 'how',
  'i', 'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'please', 'replace', 'should', 'the', 'this',
  'to', 'what', 'when', 'where', 'with', 'would', 'you', 'your',
]);
const faqWords = /\p{Script=Han}+|[\p{Script=Latin}\p{Nd}]+(?:[._-][\p{Script=Latin}\p{Nd}]+)*/gu;
const faqModel = /^[a-z]+-\d[a-z0-9]*(?:[._-][a-z0-9]+)*$/u;
const compactFaqCode = /^(?!ip(?:x\d|\d{2}))([a-z]{1,3})\d{1,5}[a-z]{0,2}$/u;
const faqIncompleteModel = /(?:型号|机型|款号)\s*(?:[是为:]|[写标]着?)?\s*["'“「『]?\d+["'”」』]?(?![\w.-])|(?<![\w.-])\d+["'”」』]?\s*(?:,\s*[^,。!?;]{0,8})?(?:[没缺少][^,。!?;]{0,6}(?:字母|[前后]缀)|(?:字母|[前后]缀)[^,。!?;]{0,6}[没缺少]|看不全|不完整)/u;
const faqOrderCode = /(?:订单编号|订单号|运单号|(?<!下)单号)[\s:#为是]*[a-z\d]+(?:[._\u2010\u2013-][a-z\d]+)*(?:\s*[、和及与]\s*[a-z\d]+(?:[._\u2010\u2013-][a-z\d]+)*)*/gu;
const faqModelReference = /(?:((?<!是)不是(?![^,。!?;]*(?:[吗么吧呢]|\?)))|(?:问的|咨询的)是|现在(?:想)?问|这[台款根支](?:上)?(?:写|标)的是)\s*:?\s*(?:那[个台款根支]\s*)?([a-z\d]+(?:[._\u2010\u2013-][a-z\d]+)*)/gu;
const faqModelComparison = /两款都|同一个|比较|对比|区别|差别|相同|一样/u;
const faqModelFit = /搭配|配合|适配|兼容|通用|共用|换装|互换|套在|照样用|(?:能|可以).{0,6}换上去?(?=[?吗么呢。!]|$)/u;
const faqComparative = /(?:哪\p{Script=Han}{1,3}|谁)[^,。!?;]{0,10}(?:更(?!换|改|正)|较)/u;
const faqInquiry = /怎么|怎样|如何|哪|什么|能不能|能否|是否|[吗么]/u;
const faqUncertainModel = /[或疑]|可能|没法|无法|不[确知清]|看不清|如果|假如|要是|假设|不一定|好像|说不准|忘了|记不|没看清|也许|听说|据说/u;
const faqModelTarget = /我家是|(?:问的|咨询的)是|想问|查询|(?:现在|这次)(?:想|要|只)?[给问查找买换]|另[一外][个款支台件根本套]/u;
const faqModelDash = /[\u2010\u2013]/gu;
const faqModelWord = /[\p{Script=Latin}\p{Nd}]+(?:[._\u2010\u2013-][\p{Script=Latin}\p{Nd}]+)+/gu;
const faqTopics = [
  /出库|发货|寄出/u, /冰箱|冷藏/u,
  /补发|漏发|漏寄|缺件|短少|(?<![至最])(?:少发|[少缺]了?[一两二三0-9][件瓶支盒片袋个])/u,
  /保质期|有效期|有效日期/u, /邮费|运费/u, /开票|发票/u, /试用装|小样/u,
];

const faqOtherService = /运费|邮费|(?:快递|寄回|配送)费|价保|价格保护|补差|差价|电话|手机号|联系方式/u;
const faqTopicShift = /[发寄]错(?:过|已经?处理完了?)[。!;](?!.*(?:登记|报[备告]|备案|售后|错件|退换|换货))(?=[^。!?;]*(?:清[洗洁理]|保养|安装|通用|适配)(?:一[次回])?[吗呢么]?[。!?;]*$)/u;
const faqWrongItem = /(?<![没未])(?:错发|发错|寄错)|^(?=.*(?:收[到货]|实收|发来|(?:盒|包装|标签|瓶身|管身).{0,3}[写标]))(?=.*(?:型号|款式|规格))(?=.*(?:不符|不对|不一致|不一样|换.{0,4}(?:订单|下单)))/u;
const faqShortage = /(?<![没未不])(?:缺件|漏发|少发)|缺少.{0,4}配件|少配件|收货少件|包裹少货|^(?=.*(?:收[到货]|拆|清单|包装))(?=.*(?<![至最])少了?[一二两三几\d]+[只件瓶盒支袋])/u;
const faqOrderServices = [
  /^(?=.*(?:[哪几].{0,5}(?:图|照片)|拍什么|报损|(?:退|售后).{0,12}原因))(?=.*(?:到[货手了]|拆[包封开]|开[封箱])(?:时|发现|就|见到|商品|货品){0,5}(?:破损|开裂|裂了|压[塌坏]|坏了))/u,
  /^(?=.*(?:换货|申请换|填.{0,4}售后))(?=.*(?:尺码不合适.{0,5}换|(?:换|重发).{0,5}(?:尺码|[大小][一两几\d]+个?[码号])))/u,
  /^(?=.*(?:怎|哪|能|可|如何|查看))(?=.*(?:[查找看]|每票).{0,10}(?:物流|包裹|运单|流转|轨迹))(?=.*(?:同?一[个张]?订单|一单)[里中已经被]{0,4}(?:分包裹|分装|拆成).{0,5}(?:发货|票|运单|快递|包裹))/u,
];
const faqServices = [
  faqWrongItem,
  /^(?=.*(?:收[到货]|拆|打开|里[面头]|包装|外箱|售后))(?=.*(?<![没无不未]|没有)(?:渗[出漏]|外漏|漏液|漏出来|漏了.{0,4}[滩地箱]))/u,
  faqShortage,
  /^(?=.*(?:物流|揽收|轨迹|快递))(?=.*(?:停更|[还仍]停在|一直停|不更新|没更新|没下一条))/u,
  /^(?=.*(?:签收|交付完成|妥投))(?=.*(?:(?:未|没(?:有)?)(?:收到|拿到|找到|见到|代[收拿])|找不到|没人.{0,3}[拿收]))/u,
  /^(?=.*(?:(?:没|未)(?:发货|出库)|待发货|发货(?:之)?前|接收前))(?=.*(?:(?:改|换).{0,5}(?:地址|收件信息)|(?:地址|楼栋|门牌).{0,4}[填写]错))/u,
  /转寄|^(?=.*(?:中转|运输中|揽收|已取件|发出后|接收后))(?=.*(?:改寄|转送|寄[到往].{0,4}[另别新]|(?:改|换).{0,5}(?:地址|收件信息)))/u,
  /^(?=.*(?:发票|电子票|抬头|票.{0,6}[开出]))(?=.*(?:更正|重填|改抬头|抬头.{0,4}(?:错|修改)|(?:公司名|名字).{0,4}[错少漏]))/u,
  /^(?=.*(?:(?:未|没)拆封|封[条签口].{0,4}(?:完整|完好|未拆)))(?=.*退)/u,
];

function faqService(text: string, expected?: RegExp): RegExp | undefined {
  if ((expected && !expected.test(text)) || faqOtherService.test(text)) return undefined;
  const active = expected ? text : text.split(/这次[要问]|现在只想/u).at(-1)!.split(/[,。!?;]/u)
    .filter(clause => !/(?<!是)不是|不[想问用]|无[关需]|没关系|(?:处理|办)好|[看查](?:过|完)|已.{0,8}(?:完成|提交|结束)/u.test(clause)).join(',');
  const counts = !expected && /(?:订单|买了)\s*([一二两三四五六七八九]|\d+)([份只件盒支袋])[^,。!?;]{0,12}只(?:收到|找[到着]|拿到)了?([一二两三四五六七八九]|\d+)\2/u.exec(active);
  const count = (n: string) => /^\d/u.test(n) ? Number(n) : '零一二三四五六七八九'.indexOf(n === '两' ? '二' : n);
  const short = counts && /拍|照片/u.test(active) && count(counts[3]) < count(counts[1]);
  const [service, ambiguous] = [
    ...faqServices.filter(pattern => pattern.test(text) || (pattern === faqShortage && short)),
    ...faqOrderServices.filter(pattern => pattern.test(active)),
  ];
  return ambiguous ? undefined : service;
}

const unused = /(?:没(?:有)?|未|不曾|(?<!是)不是)(?:实际|真正|亲自)?(?:(?:使用|试用|体验)(?!说明|手册|指南|教程|方法|记录|痕迹|期限|证明|资格)|用过|试过)|全新未用/u;
const priorUse = /(?<!(?:没(?:有)?|未|不曾|不是)(?:实际|真正|亲自)?|[试使])(?:(?:试用|使用|体验|用|试)(?:过|了|后|.{1,4}之后)|已(?:经)?(?:试用|使用)|拆封试用)/u;
const beforeShipment = /(?:没(?:有)?|未|待)(?:揽[收件]|发货|出库)|(?:揽[收件]|发货|出库|快递接收)前/u;
const inTransit = /运输中|(?:揽收|发货|发出|出库|快递接收)后|已(?:经)?(?:取件|揽[收件]|发货|发走|寄出|出库)|转寄|改派|改送|改寄/u;
const faqParts = [/滤网/u, /清洗剂/u, /耗材/u];
const stock = /有货|库存|缺货|补货|预留|存货/u;
const faqRequirements: (RegExp | [request: RegExp, evidence: RegExp, context?: RegExp])[] = [
  /警告|警报|报警|告警/u, [/语音(?:唤醒|控制)|声控/u, /语音|声控/u],
  [/查(?:看|询)?物流/u, /物流|运单|包裹|快递/u],
  [/(?:[和与及].+(?:能|可以)(?:一起|同时)(?:[吗么?]|操作|进行|执行|用|做|$)|能同时.{2,}[和与及].+吗)/u, /一起|同时|分别|分开|先.+再/u],
  [/驱动(?:程序|软件)|(?:安装|下载|更新|卸载).{0,8}驱动|驱动.{0,8}(?:安装|下载|更新|卸载)/u, /驱动|driver/u],
  [/[修测]费(?!劲)|收费|收钱/u, /收费|费用|免费|[修测]费|收钱|\d+\s*元/u, /报修|维修|检测/u],
  /纸质(?:发)?票|纸票|纸版/u, /(?:增值税)?专用发票|专票/u, /合并开|合开|合票/u,
  /价保|价格保护|补差|退差|差价|价差/u, [/保修|质保|保固/u, /保修|质保|保固|(?:免费|无偿)维修/u],
  /授权书|授权证明/u, /电话(?:号码)?|手机号|联系方式/u,
  [/(?:感应|探测)(?:视野|范围|角度|距离)/u, /视野|范围|角度|距离|区域|覆盖|米|度|°/u],
  [/收银系统|pos机/u, /收银|pos机/u], [/贺卡|祝福卡/u, /贺卡|祝福卡|留言卡/u, /单独寄|补[寄张]|附上/u],
  [/(?:样式|模板|数据|记录).{0,10}(?:下载|导出)/u, /下载|导出|另存/u],
  [/街道号|门牌号/u, /收件|门牌|地址/u, /改|错/u],
  /积分/u, /折扣|打折|优惠券/u, /包邮|免邮/u,
  /单卖|单独卖|单买|单独买|另购|另[外行]?[购添买]|单独[购售]|零售|有卖/u,
  [/只买|买同款/u, /单卖|单买|另购|只买|买同款|怎么买|购买|选购|配件区/u],
  [/有.{0,3}赠|附赠/u, /赠|随单送/u], [/多少钱/u, /价格|售价|多少钱|[¥￥元]/u], [/原装底座/u, /底座/u], /涂层/u, /密封垫/u, /密封圈|胶圈/u, /网罩|护网/u, /洗碗机|机洗/u,
  [/保温/u, /保温|恒温|保持温度/u], /内置电池|电池供电/u, /续航|充满.{0,8}(?:小时|分钟)/u, /防水等级|防水级别|ip[x\d]\d/u,
  /分贝|噪[声音]/u,
  [/(?:自动|自己|定时)关机/u, /(?:自动|自行|自己|定时)(?:关机|关停|断电|切断电源)/u], /瓦特|[几少\d]瓦|(?<![\w.\p{Dash}])(?:\d+\p{Dash})?\d+(?:\.\d+)?\s*w\b|功率/u,
  /合并发货|并到一个包裹|合(?:单|箱|包裹)/u, /预约.{0,8}(?:送货|配送|派送)|指定.{0,5}(?:送达|送货)/u,
  /送达时间|运输时[长间]|多久.{0,3}(?:送达|到货)|(?:路上?|运输|快递).{0,6}(?:几天|多久)/u,
  /到账|入账/u, /材质|(?:材料|塑料)(?:型号|代码)/u, /自动暂停|暂停加热/u,
  /适配|通用|兼容|换装|互换/u, /(?:充满|满电).{0,10}(?:几|多少|\d+)杯/u,
  /(?:加热|烧).{0,8}(?:几分钟|多久|耗时)/u,
  [/(?:型号|款号).{0,5}(?:磨[掉损]|蹭掉|看不清|模糊)|(?:不确定|看不清|分不清).{0,8}[a-z]+-?\d+.{0,6}还是/u,
    /辨认|通用|所有型号|确认型号|不分型号|型号不[明清]/u],
  [/(?:几|多少)(?:毫升|毫克|ml|mg)的\p{Script=Han}/u,
    /(?<!净)含量|添加量|用量|(?:含有|加入|添加|需|用).{0,8}(?:毫升|毫克|ml|mg)|(?:毫升|毫克|ml|mg)的/u],
  [/(?:几|多少)(?:厘米|毫米|公分)|长宽|净宽|净深|实际长度/u, /厘米|毫米|公分|\d\s*(?:cm|mm)|尺寸|长度|长宽|多长|多宽|多厚/u],
  [/直径|内径|口径|芯径/u, /直径|内径|口径|芯径|圆形|横向|尺寸/u], [/厚度|最薄|多厚/u, /厚度|厚薄|最薄|多厚|毫米|\d\s*mm/u],
  [/展开.{0,9}(?:多|宽|长|尺寸)/u, /展开|打开后|铺开/u],
  [/每平方米|(?:多少|几)克|净重/u, /重量|克重|纸重|净重|多重|公斤|克|\d\s*[mk]?g\b/u],
  [/什么颜色|哪种颜色|颜色.{0,6}选|有.{0,2}[绿红蓝黄白黑紫橙粉灰]色.{0,3}吗/u, /颜色|色号|配色|[绿红蓝黄白黑紫橙粉灰棕金银](?:色|与|和|[、,。]|$)/u],
  [/哪种材料|什么材料|纤维成分/u, /材料|材质|纤维成分/u], /织法|编织/u,
  /反光/u, /褪色|色牢度/u, /排水|漏水孔/u, /几层|层数/u, /年份|哪一年/u,
  [/几号电池|电池型号/u, /电池/u], [/能存放|能放多久/u, /存放|保存|保质期|有效期|能放多久/u],
  [/调节.{0,8}高度/u, /调节|可调|高度/u],
  [/最大风|最高档|高速档/u, /高档|高速|最大风|最高档|强风|全速|最大转速/u, /续航/u],
  [/税号.{0,5}[错误改]|[修改].{0,4}税号/u, /税号|纳税人识别号|重开|重新开具/u],
  [/预约|时间上门/u, /预约|约定时间|指定时间|预留/u], [/有货|库存|缺货|补货|预留/u, stock],
  [/报销/u, /报销|留底/u, /照片|拍照/u], /补打|重打|重新打印/u, /密码|口令/u, [/(?:售后|退款|订单)进度|到哪一步/u, /进度|进展|阶段|到哪一步/u],
  [/运费|邮费/u, /运费|邮费|(?:寄回|配送|快递|退回)费/u],
  [/无理由|没故障|没问题|没毛病|非质量|不是质量|普通退货/u, /无理由|非质量|普通退货|个人原因/u, /运费|邮费/u],
  [/最[短长].{0,6}多长/u, /长度|多长|厘米|毫米|\d\s*(?:cm|mm)/u],
  [/(?:如何|怎么).{0,6}拆下来/u, /拆卸|拆下|卸下|取下|抽出|拧开|拧松|取出/u], [/透到|透过|渗透/u, /透|渗/u],
  [/前进|推进/u, /前进|推进|行程/u, /几毫米/u],
  [/几[片支只根个粒]/u, /数量|包装规格|[一二三四五六七八九十两\d几]\s*[片支只根个粒]/u, /一[包盒袋套份]|(?:一共|总共|共)有?几[片支只根个粒]/u],
  [/转寄|改寄/u, /转寄|改寄|改送|转送|改派/u, /仓/u],
  [/补寄|补发/u, /补寄|补发|重寄|重发/u, /[几多]天|多久/u],
  [/银行卡/u, /银行卡|原路|原支付/u, /退款|退回|到账/u],
  /评论|晒单|评价/u, /掉漆|脱漆|掉色/u, /垃圾|回收|丢弃/u,
  [/(?:算|属于).{0,4}质量问题/u, /认定|属于|判定|算质量/u],
  [/还能.{0,5}(?:用|贴)/u, /重复|多次|二次|再次|接着用|重新贴/u, /撕下|揭下/u],
  [/售后|工单/u, /售后|工单/u, /到哪一步|进度|进展/u],
  [/插头.{0,6}多远/u, /电源线|线长|插头.{0,6}多远|线.{0,4}(?:厘米|毫米|米)/u],
  /华氏/u, /解锁|解除锁定/u, /百分之|百分比|占比/u,
];

function normalizeFaqText(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

function faqQueryFocus(text: string) {
  const focus = text.split(/(?:而是|这次|现在|我|只)只?[想要]?问(?:的是)?|想问|只想知道|请问/u).at(-1)!
    .replace(/^(?:之前)?已(?:经)?.{0,18}?过.{0,8}?了(?=\p{Script=Han})/u, '');
  const tail = focus.split(/[。!;]+/u).at(-1)!;
  return /^\s*[a-z]+-?\d|[选用要]几|多[少长宽高厚重久]|什么(?:尺寸|规格|型号)/u.test(tail) ? tail : focus;
}

function requestedFaqAttributes(text: string, wrongItem: boolean) {
  const clauses = text.split(/[,。!?;]+/u).filter(part => part.trim()
    && !/(?:不是问|不问|不需要|不考虑|不要|不用|不再问|无需|不关心|无关|已解决|我知道|(?<!是)不是(?:最高|最大|高速))/u.test(part)
    && (!/(?:已(?:经)?|之前|早就).*(?:[买购办换装用收寄洗](?:过|了|好|完)|完成|成功)/u.test(part)
      || /(?:还[能想要需]|能否|能不能|怎么|多少|多久|是否|吗|么)/u.test(part)));
  const matches = (pattern: RegExp) => clauses.some(clause => pattern.test(clause));
  const required = wrongItem ? [] : faqParts.filter(matches);
  if (!wrongItem && /杯盖(?:\s*$|能|可|怎么|如何)(?!.*杯身)/u.test(clauses.at(-1) ?? '')) required.push(/杯盖|杯子?的盖/u);
  for (const rule of faqRequirements) {
    const [request, evidence, context] = Array.isArray(rule) ? rule : [rule, rule];
    if (matches(request) && (!context || matches(context))) required.push(evidence);
  }
  if (matches(/退[货回换]|能.{0,3}退/u)) {
    const states = [unused, priorUse].filter(matches);
    if (states.length === 1) required.push(states[0]);
  }
  if (matches(/(?:改|换).{0,6}(?:地址|收件|省份|门牌)/u)) {
    if (matches(beforeShipment) && matches(inTransit)) {
      const current = clauses.filter(part => /^(?:但(?:是)?|却)?现在/u.test(part)).at(-1);
      if (current && inTransit.test(current) !== beforeShipment.test(current)) {
        required.push(inTransit.test(current) ? inTransit : beforeShipment);
      } else if (clauses.some((part, i) => i > 0 && /已(?:经)?揽[收件]/u.test(clauses[i - 1])
        && /^\s*(?:但(?:是)?|却)(?:仓库|商家|卖家|物流|客服|快递|系统|平台|店家|订单)(?:那边|还|仍)?(?:说|显示|提示|写着)(?:没(?:有)?|未)(?:揽[收件]|发货|出库)\s*$/u.test(part))) {
        required.push(beforeShipment, inTransit);
      }
      return required;
    }
    if (matches(beforeShipment)) required.push(beforeShipment);
    else if (matches(inTransit) || matches(/揽收|揽件/u)) {
      required.push(/转寄|改送|改寄|改派|地址|收件/u, inTransit);
    } else if (matches(/已(?:经)?(?:付款|支付)/u)) {
      required.push(/已付|已支付|付款后|支付后|发货前|未发货|待发货|快递接收前|出库前|待出库/u);
    }
  }
  return required;
}

type FaqPair = [first: string, second: string, topic?: [subject: string, action: string]];

function selectedOperation(parts: string[], model: string, { questions, inputs }: FaqIndex, faq: FaqSnapshot['faq']) {
  const clauses = /^(?:再?补(?:充)?|更正)(?:一下)?$/u.test(parts[0]) ? parts.slice(1) : parts;
  if (clauses.length !== 3) return;
  const [first, second, ask] = clauses;
  const use = /^(?:这次|本次|目前|桌上)?我?(?:要用|想用|拿)的是\s*(\p{Script=Han}+)\s*(\w+)$/u;
  const setAside = /^(?:(?:上面|之前|刚才)(?:说|提到)的)?(\p{Script=Han}+)\s*(\w+)\s*(?:可以)?(?:这次|先)?(?:放一边|搁置|不用)$/u;
  const active = use.exec(first) ?? use.exec(second);
  const old = active && setAside.exec(active[0] === first ? second : first);
  if (!active || !old || old[2] !== model || active[2] === model
    || questions.get(active[2])?.some(q => q.terms.has(model))) return;
  const prompt = ask.replace(/用这[个台款]新?(?:机器|设备|机)/u, '').replace(/^只(怎么|如何|怎样)/u, '$1只');
  const action = /^(?:怎么|如何|怎样)(?:只|单独)(\p{Script=Han}+)$/u.exec(prompt)?.[1].replace(/^(.)(?:个|一下)(.)$/u, '$1$2');
  if (!action || /不|没|未|别|还是|或者/u.test(action)) return;
  const [a, b] = [active, old].map(([, brand, code]) => {
    const matches = [];
    for (const i of new Set(questions.get(code)?.map(q => q.documentIndex))) {
      const { entry } = faq[i];
      const title = normalizeFaqText(entry.title);
      const prefix = brand + ' ' + code + ' ';
      const notes = normalizeFaqText([entry.answerText, ...inputs[i].questions].join(' '));
      const other = code === model ? active : old;
      if (entry.applicabilityNote || entry.riskNote || !title.startsWith(prefix) || notes.includes(other[1]) || notes.includes(other[2])) return;
      const topic = /^(.+?)(?:怎么|如何|怎样)(?:只|单独)(.+)$/u.exec(title.slice(prefix.length));
      if (topic?.[2] !== action) {
        if (title.includes('只' + action) || title.includes('单独' + action) || inputs[i].questions.some(q => q.includes(action))) return;
        continue;
      }
      if (entry.productRefs.length || entry.scenarioRefs.length || entry.familySourceId
        || /系列通用|全系列|型号|所有款|各款|两款|均可|模式下|仅限于/u.test(notes)
        || notes.match(faqWords)?.some(t => compactFaqCode.test(t) && t !== code)) return;
      matches.push({ i, entry, topic: topic[1] });
    }
    return matches.length === 1 ? matches[0] : undefined;
  });
  if (!a || !b || a.topic !== b.topic || faq[a.i].sourceId !== faq[b.i].sourceId
    || a.entry.category !== b.entry.category
    || /^(?:[a-z]+-[a-z]+ )?(?:(?:把|打开|合)[^。；;，,\n]+[，,]){0,2}单?按「?(\p{Script=Han}+)」?键(?:即可|，随后取走\p{Script=Han}+)?。?$/u.exec(b.entry.answerText)?.[1] !== action) return;
  const aliases = (i: number) => inputs[i].questions.flatMap(q => {
    const text = normalizeFaqText(q).replace(/[?。]$/u, '').replace(/^[\w\p{Script=Han}]+ (?:这款)?/u, '');
    const match = /^(?:如何|怎么|能不能|可不可以)?(?:跳过|关掉|关闭|不想|不看|不弹出)(\p{Script=Han}+?),?(?:直接|只|单独)(\p{Script=Han}+)$/u.exec(text);
    return match ? [[match[1] === '抽真空' ? '抽气' : match[1], match[2]]] : [];
  });
  const prior = aliases(b.i);
  const steps = /^(?:[a-z]+-[a-z]+ )?(?:(?:选(?:择)?|切换为)(普通)?(\p{Script=Han}{2,4}?)(?:模式)?|将\p{Script=Han}{1,3}转到「(\p{Script=Han}+)」[，,]合盖)[，,]短按(?:启动键?|开始键?|旋钮)开始(\p{Script=Han}+)[。.]?$/u.exec(a.entry.answerText);
  if (!steps) return;
  const [, normal, control, setting, operation] = steps;
  if (setting && setting !== operation && !(a.topic.endsWith('封口机') && action === '封口' && setting === '封边' && operation === '热封')) return;
  if (control && !a.topic.includes(control) && !action.includes(control) && !(normal && control === '票据' && operation === '出票')) return;
  if (operation !== action && !(action === '封口' && operation === '热封' || action === '打印凭证' && operation === '出票')) return;
  if (aliases(a.i).some(([skip, mode]) => mode === (setting ?? operation)
    && prior.some(([step, op]) => step === skip && op === operation))) {
    return { models: [active[2]], document: a.i };
  }
}

function conflictingLimits(text: string, rows: IntakeQueryRow[]) {
  if (rows.length !== 2 || rows.some(r => r.applicabilityNote || r.riskNote)) return false;
  const worn = /^(?:我(?:手上|这台)?)?可能是\s*(\w+)\s*,?\s*也?有?可能是\s*(\w+)\s*[,。]\s*(?:型号|款号|后缀)(?:已经?)?(?:磨[掉损]|看不清|模糊)了?[,。]\s*这[台款个件](?:能夹多厚|夹\p{Script=Han}{1,4}最厚能夹多少)[?。]?$/u.exec(text);
  if (!worn) return false;
  const codes = worn.slice(1);
  const [x, y] = rows.map(row => {
    const title = normalizeFaqText(row.title);
    const answer = normalizeFaqText(row.answerText);
    const value = /^((?:[a-z]+-[a-z]+ )?(?:\p{Script=Han}+ )?(\w+) (?:\p{Script=Han}+[宽长高] \d+ 毫米,)?(?:主夹座)?(?:最大夹持厚度为?|夹持厚度上限为|的\p{Script=Han}{1,3}夹适用于厚度在\s*\d+(?:\.\d+)?\s*到)\s*)(\d+(?:\.\d+)?)(\s*毫米(?:之间的\p{Script=Han}+)?(?:,包含两端)?[。.]?)$/u.exec(answer);
    if (!value) return;
    const [, start, code, max, end] = value;
    const names = title.match(faqWords)?.filter(t => compactFaqCode.test(t));
    if (names?.length === 1 && names[0] === code && codes.includes(code) && /夹.*厚度/u.test(title)
      && !/系列|共用|两款|通用款|[辨标痕缀]|识别|区分|判断|确认|查看/u.test(title)) return { code, subject: (title + start + end).replaceAll(code, ''), max: Number(max) };
  });
  return x && y && x.code !== y.code && x.subject === y.subject && x.max !== y.max;
}

type FaqTopic = ReadonlySet<string> | { questionTerms: ReadonlySet<string> } | { action: string; part: string; procedure: boolean };

function selectFaqModel(terms: readonly string[], text: string, index: FaqIndex, faq: FaqSnapshot['faq'], wrongItem: boolean): {
  models: string[]; topic?: FaqTopic; detail?: RegExp; document?: number; excluded?: string[]; separate?: true; checkTopic?: boolean; joint?: boolean; pair?: FaqPair; prefer?: string; unresolved?: true;
} {
  const { compactPrefixes, inputs, questions } = index;
  const dashed = terms.filter(term => faqModel.test(term));
  const compact = dashed.length ? [] : terms.filter(term => compactFaqCode.test(term));
  const codes = dashed.length ? dashed : compact.filter(code => compactPrefixes.has(compactFaqCode.exec(code)![1]));
  if (!wrongItem && compact.length === 2 && !text.match(faqModelReference) && !faqModelTarget.test(text)
    && !faqModelFit.test(text) && !faqModelComparison.test(text) && !faqComparative.test(text)) {
    const { prefer } = faqModelPair(text, compact);
    const parts = text.split(/[,。!?;]+/u).map(part => part.trim()).filter(Boolean);
    if (codes.length === 1) {
      const choice = selectedOperation(parts, codes[0], index, faq);
      if (choice) return choice;
    }
    const [source, label, subject] = parts;
    const held = parts.length === 3
      && /^(?:手[上里]|我)这[款台个件](?:实物|底贴|背标|铭牌)(?:写|标)(?:的?是)?\s*(\w+)$/u.exec(label)?.[1];
    const stated = !/^我/u.test(subject) && /^我只(?:关心|想了解|对)图[上中里]的\s*(\w+)\s*(?:感兴趣)?$/u.exec(source)?.[1];
    const self = /^我[的这]/u.test(subject)
      && /^(?:示意|演示|广告|主|详情|商品|说明|宣传)?图[上中里]?(?:是|写着?|标注)\s*\w+$/u.test(source);
    const wanted = prefer && held === prefer && (self ? held : stated);
    if (wanted && !faqService(faqQueryFocus(text))) {
      const topic = /^(?:我的)?(\p{Script=Han}+?)(?:附带|包含|带有|配有|自带)(\p{Script=Han}+)吗$/u.exec(subject);
      const [a, b] = compact.map(code => {
        const hits = questions.get(code);
        if (!topic || hits?.length !== 1 || !/^[a-z]{2}/u.test(code)) return;
        const i = hits[0].documentIndex, entry = faq[i].entry;
        if (entry.productRefs.length || entry.scenarioRefs.length || entry.familySourceId) return;
        if (normalizeFaqText(entry.title) !== code + ' ' + topic[1] + topic[2] || inputs[i].questions.length) return;
        const answer = /^([\w-]+ )?(?:附带|不带|包含|不含|配有|没有)(\p{Script=Han}+)[。.]?$/u.exec(entry.answerText);
        return answer?.[2] === topic[2] ? { entry, source: faq[i].sourceId, prefix: answer[1] } : undefined;
      });
      if (a && b && a.source === b.source && a.prefix === b.prefix && a.entry.category === b.entry.category
        && a.entry.applicabilityNote === b.entry.applicabilityNote
        && a.entry.riskNote === b.entry.riskNote && !compact.some(code =>
          normalizeFaqText(a.entry.applicabilityNote + ' ' + a.entry.riskNote).includes(code))) return { models: [wanted] };
    }
  }
  const fallback = { models: dashed };
  if (!codes.length || codes.length > 2) return fallback;

  const wording = text.replace(faqModelDash, '-');
  const variant = /([\w.-]+)\s*的\p{Script=Han}{1,6}版\s*(\1[a-z0-9]+)(?![\w.-])/gu;
  const labels = wording.replace(variant, '$2');
  const references = [...labels.matchAll(faqModelReference)].filter(([, , code]) => codes.includes(code));
  if (codes.length === 2 && wrongItem) return fallback;

  const codesIn = (value: string) => [...new Set(faqMatchTerms(value))].filter(term => codes.includes(term));
  const target = labels.split(faqModelTarget).at(-1)!;
  const joint = { models: codes, joint: codes.length > 1 };
  const separate = /分别|各自|各(?:是|要|报|隔|多)/u.test(target);
  const fit = faqModelFit.test(target) || (!separate && /一致/u.test(target));
  const denied = codes.filter(code => references.some(ref => ref[1] && ref[2] === code
    && !((fit || faqModelComparison.test(target) || faqComparative.test(target)) && codesIn(labels.slice(ref.index + ref[0].length)).includes(code))));
  if (denied.length === 2) return { models: [], unresolved: true };
  if (denied.length) return { models: codes.filter(code => !denied.includes(code)), excluded: denied };
  if (codes.length === 1 || dashed.length === 2 && /另[一外][个款支台件根本套][^。!?;]*[。!?;]\s*选哪[台款][^。!?;]*[。!?;]?$/u.test(labels)) return joint;
  const unknown = codes.some(code => !questions.has(code));
  const isolated = dashed.length === 2 && !questions.get(codes[0])?.some(q => q.terms.has(codes[1]));
  if (isolated && /[这那]台[^,。!?;]*(?:发送|复制|传输|同步|转移)[给到至][^,。!?;]*[那这]台/u.test(target)) return joint;
  if (isolated && !unknown) {
    const addressed = /装上去|共用|本机|自己的/u.test(target) ? undefined : addressedModel(labels, codes, index);
    if (addressed) return addressed;
  }
  if (target !== labels && !/不是/u.test(target)) {
    const selected = codesIn(target);
    if (selected.length === 1) {
      if (/(?:[接装放插套]|兼容|适配).*(?:原装|自家|本机|自己的)/u.test(target) && !/它|那|这[只个款]|我家|家里/u.test(target)) {
        return { models: selected, excluded: codes.filter(code => !selected.includes(code)) };
      }
      const object = /(?:用|[装接插放套扣配按卡][得不]?[上下在到进])\s*(?:原[来先有]|[以之从]前|我家|家里|手[里头上]|前面|现成|刚才)?买?的?[那这]?一?[只个台款]?[旧老]?的?(?:原装)?([^,。!?;]*)/u.exec(target)?.[1];
      const linked = object !== undefined && [...faqMatchTerms(labels.slice(0, -target.length))].some(term =>
        !codes.includes(term) && (object.startsWith(term) || /^(?:它|[面去来上]?(?:能用|可以)?[吗呢么不]?$)/u.test(object))
        && questions.get(term)?.some(q => codes.every(code => q.terms.has(code))));
      return linked || fit ? joint : { models: selected, checkTopic: /装上去/u.test(target) };
    }
  }
  if (fit || faqComparative.test(target) || /分别是\s*\w/u.test(target)) return joint;
  if (separate) {
    if (unknown) return joint;
    if (/[长宽高厚深]{2,}各/u.test(target)) {
      return { models: codes, separate: true, pair: dashed.length ? undefined : faqModelPair(text, codes).pair };
    }
    const order = /[,。!?;\s]\s*请?先说([前后])者[。!?]?\s*$/u.exec(wording);
    const list = /^(?:这两款|我想问|请问)?\s*([\w.-]+)\s*(?:[和跟与及、,]|对比)\s*([\w.-]+)(?![\w.-])\s*[,的]?([^,。!?;]*?)(?:,|有区别吗\?)?(?:分别|各自?)?(?:有(?:几|多少)个|是(?:多少|什么)|(?:要?隔几天|多久)(\p{L}+)一次)(?:\?能否分别说明)?[?。]?$/u
      .exec(wording.slice(0, order?.index).trim());
    if (list && codes.length === 2) {
      const [, a, b, subject, action = ''] = list;
      const topic: [string, string] = [subject.trim(), action];
      if (a === codes[0] && b === codes[1] && topic.some(term => /\p{L}/u.test(term))) {
        return { models: codes, separate: true, pair: order?.[1] === '后' ? [b, a, topic] : [a, b, topic] };
      }
    }
    return { models: codes, separate: true };
  }
  if ((faqModelComparison.test(target) && !/每次|一样[装放换]回/u.test(target)) || /两(?:台|款|个版本|种型号)/u.test(target)) return joint;
  if (references.length === 1) return { models: [references[0][2]] };

  const clause = target.match(/[^,。!?;]+[!?]?/gu)?.reverse().find(part => /[?吗么]|怎么|如何|查询|需要/u.test(part));
  if (clause) {
    const asked = codesIn(clause.split(/(?<!是)不是(?=[^,。!?;]*[吗么吧呢])/u)[0]);
    if (asked.length) return { models: asked };
    const stated = /(?:^|[,、。;!])\s*(?:我的)?型号[是为]\s*([\w.-]+)\s*[。;!,]/u.exec(labels)?.[1];
    if (stated && codes.includes(stated)) return { models: [stated], checkTopic: true };
  }
  if (labels !== wording || /取消/u.test(labels)) {
    const current = labels.split(/[,。!?;]/u).filter(part => !/取消了|已取消/u.test(part));
    const active = codesIn(current.join(','));
    if (active.length === 1) return { models: active };
  }
  const suffix = /([\w.-]+)\s*(?:没[有带]|不[带含])\s*([a-z])\s*[,。!;]\s*\1\2(?![\w.-])[^,。!?;]{0,8}不(?:用|适用|参考)/u.exec(wording);
  if (suffix && codes.includes(suffix[1]) && codes.includes(suffix[1] + suffix[2])) return { models: [suffix[1]] };
  if (unknown) return joint;
  if (isolated) {
    const choice = activeModel(labels, codes, questions);
    if (choice) return choice;
  }
  return dashed.length ? fallback : { models: [], ...faqModelPair(text, codes) };
}

function faqTokens(text: string): string[] {
  return text.match(faqWords) ?? [];
}

function addressedModel(text: string, codes: string[], index: FaqIndex) {
  const conflict = /\?.+|比较|对照|对比|区别|差别|一样吗|同一个|各自|分别(?!是)|一起(?:做|操作)|对调|搬走|移走(?!并(?:清[理洗洁]|冲洗))|换.{0,2}位置|退货|换货|都要|都想|两台(?:都|的)|(?:哪一?|其中一)台|(?:另|有)一台.{0,6}[在放]|两款.+各/u;
  if (faqUncertainModel.test(text) || faqModelFit.test(text) || faqComparative.test(text) || conflict.test(text)) return;
  const groups = text.split(/[。!?;]+/u).map(s => s.split(/[,、]/u).map(s => s.trim()).filter(Boolean)).filter(g => g.length);
  const ask = groups.at(-1)?.join(',') ?? '';
  const inquiry = faqInquiry.test(ask);
  if ((!inquiry && !/想给|多久/u.test(ask)) || groups.slice(0, -1).some(g => g.some(s => /怎么|怎样|如何/u.test(s)))) return;
  const bare = /^(?:该|那)?(?:怎么|怎样|如何)(?:操作|按|弄)?$/u.test(ask);
  const active = (groups.at(bare ? -2 : -1) ?? []).filter(part => !/(?:知道|清楚|了解)了?$/u.test(part));
  const labelsIn = (part: string) => faqTokens(part).filter(word => codes.includes(word));
  const declarations = groups.flat().flatMap(part => {
    const labels = labelsIn(part);
    return labels.length === 1 ? [{ part, code: labels[0] }] : [];
  });
  // A completed task alone cannot identify the next device. Require a separate current claim.
  const previous = declarations.filter(({ part }) => !/[不没未]|准备|打算/u.test(part)
    && /^我?(?:之前|原本|刚才?|前面)[说报]|收(?:好|起来)了?$|(?:刚|已).{0,16}(?:[擦装连调]好|擦完|恢复完|连上).{0,4}$|连接好了$/u.test(part));
  const past = declarations.length === 2 && previous.length === 1 ? previous[0].code : undefined;
  let current = '';
  const ref = /\p{Script=Han}{2}[这那]一?[台卷边]/gu;
  const request = active.join(',');
  const focus = new Set<string>();
  const bound = new Set<string>();
  const marked = /([不没]带|带|确实有个?|以)\s*([a-z]+)(?!\w)/u.exec(text);
  if (marked) for (const code of codes) if (code.endsWith(marked[2]) !== /^[不没]/u.test(marked[1])) focus.add(code);
  const component = (name: string) => name.replace(/^进风滤?网$/u, '滤网');
  const describes = (code: string, ...parts: string[]) => index.questions.get(code)?.some(q => {
    const { title, questions } = index.inputs[q.documentIndex];
    return parts.every(part => title.includes(part) || questions.some(t => t.includes(part)));
  });
  const missing = /缺(\p{Script=Han})那台/u.exec(ask)?.[1];
  for (const { code, part } of declarations) {
    const claim = part.replace(code, '#').replace(/\s/gu, '');
    if (/别给|不要|不用|不问|不是|不[在放摆]|[没未][在放摆]|同事.{0,4}拿走/u.test(part)) continue;
    const explicit = active.includes(part) && (faqInquiry.test(part) ||
      /用#|换[成到]了?#|轮到#|(?:完整.{0,2}是|要连|把前面说的|铭牌.{0,4}|问的是|要.{1,5}的是|能给我.{1,6})#|#这边|这台#|^新的?#/u.test(claim));
    const nearby = /^(?:我?正?站?在#(?:这台)?(?:前面|旁边)|#(?:就|正)?在我?手[边上里]用?|#我?现在用)$/u.test(claim);
    const condition = /^#的(.{2,4})([积堵沾粘卡漏结].)了$/u.exec(claim);
    const name = /^(?:现在|桌子)?(.{2,3}?)(?:还?有|是)#$/u.exec(claim)?.[1]
      ?? /^#(?:在|放[在进]?)(.{2,3})$/u.exec(claim)?.[1]
      ?? (condition && (ask.includes('这台的' + condition[1])
        || component(condition[1]) === '滤网' && /[那这]台的网/u.test(ask))
        && describes(code, condition[1]) ? condition[2] : undefined)
      ?? (/安装|装上|怎么装/u.test(ask) ? /^#打算放[在进]?(?:有.{1,3}的)?(.{2,3})$/u.exec(claim)?.[1] : undefined);
    const place = name && (request.includes(name + '这') || request.includes(name + '那') || ask.includes('我在' + name));
    if (place && declarations.some(other => other.code !== code && other.part.includes(name))) return;
    const replaced = /^我?(?:今天|刚刚?|现在|已经?)?(?:换[到成来]了?|改用|搬来)#(?:后.*)?$/u.test(claim);
    const role = /[这那]一?[台卷边]/u.test(ask) && (
      replaced && /换[来过上]|新|顶班/u.test(ask)
      || /^#(?:刚刚?|已经?)?(?:搬来|[搬送]到我?家)了?$/u.test(claim) && /搬来|搬到我/u.test(ask)
      || /^#刚刚?搬到.{1,6}(?:旁边|附近)$/u.test(claim) && /搬过去/u.test(ask)
      || /正在用|正用/u.test(ask) && /^(?:#我?现在用|(?:现在)?手[边上里](?:用|打.{1,3})?的是#)$/u.test(claim)
      || nearby && /手[边上里]/u.test(ask));
    const state = missing && /^缺(.{1,5})的是#$/u.exec(claim)?.[1].endsWith(missing);
    if (past && past !== code) {
      const confirmed = /^(?:我?(?:现在|正在|当前)用的是|(?:现在|接下来)?轮到|下一台是)#$|^#是我(?:现在|正在|当前)用的?$|^#这次也?要连$/u.test(claim)
        || /^(?:(?:实际(?:机器)?)?铭牌上?(?:[写标]的?是|的实际型号是)|完整的?是)#$/u.test(claim);
      const subject = claim === '还有台#' && request.startsWith(part + ',它');
      if (subject || /[前后]者/u.test(ask) || confirmed || nearby || replaced && claim.endsWith('#') || active.includes(part) && /^旁边的#/u.test(claim)) current = part;
      else if (!replaced && /换[到成]|改用|轮到/u.test(claim)) return { models: [code], unresolved: true as const };
    }
    if (part === current || inquiry && (explicit || place || role || state || /我[这那]台/u.test(ask) && /#是我的/u.test(claim) || nearby && active.includes(part))) {
      focus.add(code);
      bound.add(part);
    }
  }
  const remaining = /剩下那一?台的?(\p{Script=Han}*?)(?:怎么|如何|怎样)(?:拆洗|清洗|清洁|清理)(\p{Script=Han}*)$/u.exec(ask);
  if (remaining && !!remaining[1] !== !!remaining[2]) {
    const done = new Set(declarations.filter(({ part, code }) => {
      const subject = /^#的(\p{Script=Han}{2,6}?)我?(?:已经?)?(?:清[理洁洗]?|洗)[完好]了$/u.exec(part.replace(code, '#').replace(/\s/gu, ''))?.[1];
      const target = remaining[1] || remaining[2];
      return subject && component(subject) === component(target) && describes(code, subject, target);
    }).map(c => c.code));
    if (done.size === 1) {
      focus.add(codes.find(code => !done.has(code))!);
      for (const { part, code } of declarations) if (/^#\s*在.{2,3}$/u.test(part.replace(code, '#'))) bound.add(part);
    }
  }
  if (focus.size !== 1 || !inquiry && !current) return;
  const [code] = focus;
  const extra = groups.slice(0, bare ? -2 : -1).flat().some(part => {
    const labels = labelsIn(part);
    return !bound.has(part) && !labels.some(t => t !== code)
      && !(marked && (/铭牌|尾号|后缀|结尾|型号|完整/u.test(part) || part.includes(marked[0])));
  });
  const context = groups.flat().filter(part => !labelsIn(part).length || labelsIn(part).includes(code)).join(',');
  if (current && /旧[机款]|两台|多久/u.test(ask)
    || extra && !labelsIn(request).includes(code) || /[无错未]|(?<!分)别|[不没](?!带\s*[a-z]|一样)|带电|通电|开机时|条件下/u.test(context)) {
    return { models: [code], unresolved: true as const };
  }
  const action = active.filter(part => {
    const labels = labelsIn(part);
    return part !== current && (!labels.length || labels.length === 1 && (faqInquiry.test(part) || /把|要连|轮到|在哪|撤掉/u.test(part)));
  });
  for (const { part, code: model } of declarations) {
    if (model === code && /换[到成].{0,15}后.{2,}/u.test(part)) action.push(part.split('后').at(-1)!);
  }
  if (active.some(part => part.replace(/\s/gu, '').startsWith('新的' + code)) && /^\d+\s*%/u.test(active.at(-1) ?? '')) {
    const previous = groups.at(-2)?.find(part => /的.+我会.{1,3}$/u.test(part));
    if (previous) action.push(previous);
  }
  if (current && past) {
    const next = /下一台|接下来/u.test(current);
    const pending = next || /这次|轮到/u.test(current);
    const held = pending && /^我?(?:正在?|现在|手上)用的/u.test(previous[0].part) && /^(?:这台|正在?用的)/u.test(ask);
    // A turn in the queue proves neither possession nor replacement.
    const switched = /换[成来到]|改用/u.test(current);
    if (!held && (next && !/下一台|它|[前后]者/u.test(ask)
      || (next || /这次/u.test(current) || /[前后]者/u.test(ask)) && /这台/u.test(ask)
      || /换上/u.test(ask) && !switched
      || /正在?用/u.test(ask) && !switched && !/用/u.test(current))) {
      return { models: [code], unresolved: true as const };
    }
    if (current.startsWith('旁边的')) action.unshift(current.slice(current.indexOf(code) + code.length));
    const prompt = action.join(',').replace(/^(?:请问|麻烦|请告诉我|先说)/u, '').replace(/^[前后]者[^,]+了,(?=[前后]者)/u, '')
      .replace(/\s|(?:正在?用|换上)的(?:[这那]台|机器)?|^这台|它的?/gu, '').replace(/从哪[儿里]?开始$/u, '哪');
    if (/^.+[前后]者/u.test(prompt)) return activeModel(text, codes, index.questions);
    const order = /^(?:[前后]者|我?想给(?:原先|旧的|刚才)那台)/u.exec(prompt)?.[0];
    const target = held ? past : !order ? code : order.endsWith('那台') ? past : declarations[order === '前者' ? 0 : 1].code;
    const task = prompt.replace(/^[前后]者/u, '')
      .replace(/给?下一台/u, ref => current.includes('下一台') ? '' : ref)
      .replace(order?.endsWith('那台') ? order : /我?想给|怎样才能/u, '怎么')
      .replace(/^要?(.+?)(?:操作)?怎么(?:做|弄|操作)$/u, '怎么$1').replace(/重启动/gu, '重启');
    return matchAddressedFaq(index, target, marked?.[2], task, task, true);
  }
  return matchAddressedFaq(index, code, marked?.[2], action.join(',').replace(ref, ' '), ask);
}

function matchAddressedFaq({ questions, inputs }: FaqIndex, code: string, suffix: string | undefined, action: string, ask: string, switched = false) {
  const normalize = (s: string) => normalizeFaqText(s).replace(/开启/gu, '打开')
    .replace(/[拿拆取]下(?:来)?|[抽取]出(?:来)?|拆卸/gu, '拆')
    .replace(/清[理洗洁]|冲洗/gu, '洗').replace(/撤[掉销]|清[掉除]/gu, '取消')
    .replace(/关机(?:预约|定时)|预约关机|定时关机/gu, '定时关机')
    .replace(/设[为成置]|调[成到节整]|改成/gu, '设置').replace(/连续|持续/gu, '续').replace(/安装|装上/gu, '装')
    .replace(/标签(?:纸)?卷|卷纸|换卷/gu, '纸卷').replace(/怎么才能/gu, '怎么');
  const removal = (s: string) => s.replace(/(?:[卸摘拔]下|[拔拿拉掏起]出|[抽移取]走|移除|卸掉)(?:来)?/gu, '拆');
  const cleaning = (s: string) => removal(s).replace(/拆(\p{Script=Han}*?)(?:并|进行|再)洗/u, '拆洗$1');
  const requestText = switched ? cleaning(normalize(action)) : '';
  const wash = /^(?:怎么把?(.+)拆洗|怎么拆洗(.+)|(.+)拆洗怎么操作)$/u.exec(requestText)?.slice(1).find(Boolean);
  if (wash) action = ask = '怎么洗' + wash;
  const phrase = normalize(action)
    .replace(/剩下|麻烦说下|\d+(?:\.\d+)?\s*%/gu, ' ')
    .replace(/我?想把|我想|要把|能给我(?:说说|讲讲|告诉我)|哪[儿里边头个]?|怎么|怎样|如何|操作|(?:[这那]一?台)|面板上|(?:上面|下面)|[的了些]/gu, ' ');
  const units = faqTokens(phrase.replace(/应该|需要|直接|入口|选项|菜单|步骤|能不能|能否|是否|麻烦|请问|管子|[吗呢么]$/gu, ' '))
    .filter(word => !faqModel.test(word) && word !== suffix && word.length > 1);
  const bigrams = (word: string) => characterUnigramBigramTerms(word).filter(term => term.length === 2);
  const vocabularyFor = (title: string, questions: readonly string[]) =>
    [title, ...questions.map(normalize)].flatMap(faqTokens).filter(t => !faqModel.test(t));
  let best: { i: number; score: number; title: string } | undefined;
  const matchedAt = new Map<string, number>();
  for (const term of units.flatMap(bigrams)) matchedAt.set(term, -1);
  let tied = false;
  for (const i of new Set(questions.get(code)?.map(q => q.documentIndex))) {
    const input = inputs[i];
    if (!input.addressed) {
      const title = normalize(input.title);
      // Keep evidence from spanning words.
      const words = vocabularyFor(title, input.questions).map(compactAlphanumeric).join(' ');
      input.addressed = { title, words };
    }
    const { title, words } = input.addressed;
    let score = 0;
    // Each evidence term is exactly two UTF-16 code units.
    let remaining = matchedAt.size;
    for (const [text, weight] of [[title, 2], [words, 1]] as const) {
      for (let j = 1; j < text.length && remaining; j++) {
        const term = text.slice(j - 1, j + 1);
        const previous = matchedAt.get(term);
        if (previous === undefined || previous === i) continue;
        matchedAt.set(term, i);
        remaining--;
        score += weight;
      }
    }
    if (switched && score && units.length === 1 && faqTokens(title).includes(units[0])) score++;
    if (score > (best?.score ?? 0)) {
      best = { i, score, title };
      tied = false;
    } else if (score === best?.score) tied = true;
  }
  const unsupported = { models: [code], unresolved: true as const };
  if (!best || tied || /[上下]限|[用耗][水电量]|历史/u.test(phrase)
    || phrase.includes('记录') && !(switched && best.title === code + ' ' + requestText.replace(/^怎么/u, ''))) return unsupported;
  const { i, title } = best;
  // A title match cannot prove a removal or a chain of actions. Warnings alone do not request them.
  if (switched) {
    const task = cleaning(title).replace(/(?:方法|指南|说明)$/u, '').replace(/^[a-z0-9._-]+ /u, '');
    const compound = (text: string) => {
      // A relative clause describes the device. 配对连接 names one operation.
      const command = text.replace(/(?:已经?)?(?:(?:配对|绑定|连接)(?:过|好)?|(?:打开|关闭|设置|修改)[^和与及后]{1,6})的/gu, '').replace(/配对连接/gu, '连接');
      if (/拆|并|且|再(?!次)|然后|接着|之后|同时|顺便|先.+后/u.test(command)) return true;
      const [before, after, more] = command.split(/配对|绑定|连接|关联|同步/u);
      if (after === undefined) return /[和与及]/u.test(command);
      // 关闭蓝牙连接 can be a single task. A separate instruction needs its own evidence.
      const verb = /恢复|设置(?=.)|重启|打开|关闭|更新|升级|取消|删除|重置|校准|修改|更改|切换|添加/u;
      const first = verb.exec(before)?.[0];
      return more !== undefined || verb.test(after) || !!first && (/[和与及后]/u.test(before) || !task.includes(first));
    };
    const routine = task.startsWith('洗') && (requestText === '怎么' + task || requestText.endsWith('怎么洗'));
    const steps = normalize(inputs[i].answer).replace(/^[a-z]+-[a-z]+ /u, '');
    const body = steps.startsWith(code + ' ') ? steps.slice(code.length + 1) : steps;
    const procedure = removal(body).split(/[。!;,\n]/u).map(s => s.trim())
      .filter(s => s && !/^(?:切勿|请勿|禁止|不要)(?:带电操作|使?用(?:硬|钢丝)刷)$/u.test(s))
      .map((s, i) => s.replace(/^(\d+)[.、]\s*/u, (mark, n) => +n === i + 1 ? '' : mark)).join(',');
    const requested = requestText.split(/怎么|怎样|如何/u).at(-1)!;
    const object = /^.[出走下掉除离](.+)$/u.exec(task)?.[1];
    if (object && procedure.includes('拆' + object) || compound(requested)
      || compound(task) || !routine && requestText.includes('洗')) {
      const part = /^请?(?:断电|断开电源)(?:后|,)(?:然后|再|请)?拆(\p{Script=Han}+?)(?:并洗|,(?:然后|再)?(?:用清?水)?洗)?$/u.exec(procedure)?.[1];
      if (part && task === '拆' + part && requestText === '怎么' + task) return { models: [code], document: i };
      if (!wash || part !== wash || !['洗' + wash, wash + '洗'].includes(task.replace('拆洗', '洗'))) return unsupported;
      return { models: [code], document: i };
    }
  }
  const vocabulary = vocabularyFor(title, inputs[i].questions);
  const terms = new Set(vocabulary.flatMap(bigrams));
  if (units.some(t => /买|购|使用|通过|用.{2,}/u.test(t) && !terms.has(t.slice(-2)))) return unsupported;
  if (units.some(word => /^[a-z\d]/u.test(word) && !vocabulary.includes(word))) return unsupported;
  const prompt = normalize(ask);
  const [permission, request = ''] = switched
    ? /(?:怎么|怎样|如何|(能不能|能否|是否|需要|可以|(?<!功)能))(.+)/u.exec(prompt)?.slice(1) ?? ['', /(?:哪|什么).{0,3}$/u.test(prompt) ? '' : prompt]
    : prompt.split(/怎么|怎样|如何|(能不能|能否|能|需要|可以)/u).slice(-2);
  const registered = (s: string) => vocabulary.some(v => v === s || /(?:怎么|怎样|如何)(.+)/u.exec(v)?.[1] === s);
  const predicate = switched && registered(request) ? request : request.replace(/[的了些吗呢么]|管子|进去$/gu, '');
  if (predicate.length > (permission ? 2 : 3)
    && !vocabulary.some(word => word.includes(permission ? predicate : predicate.slice(-2)))) return unsupported;
  if (predicate.length > 2 && !/^[把装接拆]/u.test(predicate)
    && !terms.has(predicate.slice(0, 2)) && !vocabulary.some(word => word.startsWith(predicate[0]))) return unsupported;
  if (predicate.length > 1 && phrase.includes(predicate) && vocabulary.some(v => v.includes(predicate))) {
    const prior = phrase.slice(0, phrase.lastIndexOf(predicate)).trim();
    const fields = [...vocabulary, ...inputs[i].questions];
    if (faqTokens(prior).some(word => word.length > 1 && !faqModel.test(word) && !fields.some(v => v.includes(word)))) return unsupported;
  }
  const content = units.filter(word => /^\p{Script=Han}/u.test(word));
  const tail = bigrams(content.at(-1) ?? '');
  const count = tail.filter(term => terms.has(term)).length;
  if (switched && ((prompt.match(/关闭|关掉|打开|禁用|暂停|停用|断开|取消|删除|解除/gu) ?? []).some(t => !terms.has(t))
    || /[这那一]台|[前后]者/u.test(ask)
    || predicate.length > 1 && !registered(predicate)
    || !predicate.length && tail.length && !terms.has(tail.at(-1)!))) return unsupported;
  if (count * 2 <= tail.length && (count && !terms.has(tail[0])
    || content.length === 1 && !terms.has(tail.at(-1)!))) return unsupported;
  return { models: [code], document: i };
}

function activeModel(text: string, codes: string[], questions: FaqIndex['questions']) {
  const parts = text.match(/[^,。!?;]+[!?]?/gu) ?? [];
  while (parts.length && !/[?吗么]|如何|怎样|能否/u.test(parts.at(-1)!)) parts.pop();
  if (!parts.length) return;
  if (parts.slice(0, -1).some(p => /[?吗么]|如何|怎样|能否/u.test(p))) return;
  const context = parts.join(',');
  const claims = context.replace(/设置[^,。!?;]*选哪[台款]/gu, '');
  if (faqModelFit.test(context) || faqModelComparison.test(context) || faqComparative.test(context)
    || faqUncertainModel.test(claims)
    || /哪[台款个]|还是|其中|沿用|都[能要想]|[寄送退交还]回|退[了掉货]|卖掉|转手|归还给|借给|丢了|别[问按用]|不要/u.test(claims)) return;
  const ask = parts.at(-1)!.trim();
  if (/不(?:是|要)(?:看|问)|以哪|怎么选|两[台款个]|[它他她]们|都[用有].*怎么/u.test(ask)) return;
  const verb = /(?:怎么|怎样|如何)(?:重新)?(?!操作)(\p{Script=Han}{2,})/u.exec(ask);
  const intent = verb ?? /(?<!多久)(?:能否|可以|是否|(?<![功性智节储])能)(\p{Script=Han}{2,}?)吗?\??$/u.exec(ask);
  const subject = ask.slice(0, intent?.index);
  const previous = parts.at(-2) ?? '';
  const past = /旧[机款]/u;
  const display = /演示|示范|样机|图[上里中]|视频|展示/u;
  const other = /[他她][的那]|朋友|家人|同事/u;
  const owner = subject.match(/^.*?[这那]台/u)?.[0] ?? subject;
  const source = past.test(owner) ? past : display.test(owner) ? display
    : other.test(owner) || /(?<!不是)(?<!不)[帮给替][他她]/u.test(subject) ? other : undefined;
  if (!source && parts.slice(0, -1).some(p => other.test(p)) && !/我|自己/u.test(subject)) return;
  const order = /([前后])(?:者|[面边]那台)/u.exec(subject) ?? /([前后])[面边]那台/u.exec(previous);
  if (!source && !order && /那[台款个]|旧的|原来|别的|前[面一]|^(?!(?:我想知道|我手里|我的?)?这台).+这台/u.test(subject)) return;
  const pair = /(?<![\w.-])([\w.-]+)\s*(?:[、和与及]|,\s*第二[个款台][是叫]?)\s*([\w.-]+)/gu;
  const list = [...context.matchAll(pair)].filter(m => codes.includes(m[1]) && codes.includes(m[2]) && m[1] !== m[2]);
  const mentioned = faqTokens(context).filter(x => codes.includes(x));
  const ordered = list.length === 1 ? list[0].slice(1) : mentioned;
  if (order && (ordered.length !== 2 || ordered[0] === ordered[1])) return;
  const targets = order ? [ordered[order[1] === '前' ? 0 : 1]] : parts.flatMap(part => {
    const models = part.match(faqWords)?.filter(x => codes.includes(x));
    if (models?.length !== 1) return [];
    const statement = part.replace(models[0], '#').replace(/\s/gu, '');
    if (source === past) return /^我?(?:之前|原来|原先|昨天|上午|上次)我?(?:用|拿到|收到)(?:的|了)?是?#$|^我(?:之前|原来|原先)买了?#$/u.test(statement) ? models : [];
    if (source === other) return /^(?:朋友|同事|家人|[他她]那台)(?:在?用|的)?是?#$/u.test(statement) ? models : [];
    if (source === display) return /^(?:说明|商店)?(?:示范|演示|图[上里中]|视频(?:里|展示)?|样机|展示)(?:用的?|的(?:样机)?)?是?#$/u.test(statement) ? models : [];
    const claim = statement.replace(/^(?:现在|眼下|今天|目前)?(?:我|家里我)?(?:已经|已|刚|现在|正在)?/u, '');
    const held = /^(?:收到|拿到|换[到成了]|用|拿着|手[边上里]|这边|的实物|实物|门店回照)的?(?:机器|实物)?(?:铭牌|贴纸)?(?:上)?也?(?:写了?|是)?#$/u;
    return held.test(claim) || /^(?:铭牌上?[写是]|只问我手[上边里]这台)#$|^#也是我的$|^得给.{0,6}那台#|^.{0,5}那台#正在(?:换人)?用$/u.test(claim) ? models : [];
  });
  if (new Set(targets).size !== 1) return;
  const models = [targets[0]];
  const followup = /^(?:(?:怎么|怎样|如何)(?:操作|按)?|能否|是否|合适)[吗?]*$|^操作/u.test(ask);
  if (!followup && !source && !order && !codes.some(c => previous.includes(c)) && !/^我?不(?:是)?(?:帮|问)/u.test(previous)) {
    const terms = [...faqMatchTerms(previous)];
    if (!questions.get(models[0])?.some(q => terms.some(t => q.terms.has(t)))) return;
  }
  if (intent) {
    const action = intent[1].replace(/[吗呢]$/u, '');
    let part = subject.replace(/^.*?(?:[这那][台个]|旧[机款]|[前后]者|帮[他她]问|手上|时)的?|^[我他她它]的/u, '').trim();
    if (!part && /^(?!我?不|别)\p{Script=Han}{2,5}$/u.test(previous)) part = previous;
    if (source === display && part.endsWith('同款') || part.length < 2) part = '';
    return { models, topic: { action, part, procedure: !!verb } };
  }
  let detail: RegExp | undefined;
  if (!followup) {
    if (/在哪[里儿]?\??$|哪边\p{Script=Han}{2}\??$/u.test(ask)) detail = /哪|位置|[左右侧边]/u;
    else if (/多久(?:能\p{Script=Han}{2})?\??$/u.test(ask)) detail = /多久|分钟|小时|秒|天/u;
    else if (/什么时候需要/u.test(ask)) detail = /何时|什么(?:情况|时候)|时机/u;
    else if (/什么颜色\??$/u.test(ask)) detail = /颜色/u;
    else if (!/怎么\p{Script=Han}\??$|设置.*选哪[台款]\??$/u.test(ask)) return;
  }
  const request = followup ? previous : ask.split(/多久/u)[0];
  if (!request || followup && /已经|好了|完了|解决|不用|不问|别管/u.test(previous)) return;
  const topic = new Set([...faqMatchTerms(request.replace(/机器|操作|步骤|方法|[这那]台/gu, ' '))].filter(x => !faqModel.test(x)));
  if (topic.size) return { models, topic, detail };
}

function faqModelPair(text: string, codes: string[]): { pair?: [string, string]; prefer?: string; models?: string[] } {
  if (/将来|打算|计划|准备|考虑|如果|想换|以后换|将要|明年/u.test(text)) return {};
  const clauses = text.split(/[,。!?;]+/u);
  const mentions = clauses.flatMap((clause, index) => [...clause.matchAll(faqWords)]
    .filter(([word]) => codes.includes(word)).map(([code]) => ({ code, clause, index })));
  const [left, right] = mentions;
  if (mentions.length !== 2 || left.code === right.code || left.index === right.index) return {};
  const focus = clauses.slice(right.index + 1).join(',');
  if (!focus.trim() || /分别|各自|都|均|还是|以前|旧|原来|之前|原先|当时|前者|后者|第[一二]|没|不[问是要帮替用]|别[帮替问]|看过|退[了掉]/u.test(focus)) return {};

  const role = (clause: string) => {
    if (/别(?:按|问|用)|没(?:有)?[买选]|不[问选]|(?:取消|退)了|放一边/u.test(clause)) return 'discarded';
    if (/以前|之前|原先|上[个次回]|[看查买]过|记下/u.test(clause)) return 'past';
    if (/客服|商家|广告|宣传|照片|图片/u.test(clause)) return 'source';
    if (/同事|朋友|同桌|家人|[他她]的/u.test(clause)) return 'other';
    if (/我(?:[的这家手]|[买选拿用])|家里|[买选]了|换[成回上]|改选|写|刻|型号[是为]|现在|这[回次]/u.test(clause)) return 'current';
  };
  const fromSource = /(?:客服|商家|广告|宣传|照片|图里).{0,6}[那这][台个款根支件]/u.test(focus);
  const forOther = /(?:替|帮)(?:[他她]|同事|朋友|家人)|(?:[他她]|同事|朋友|家人)(?:的|用|那)/u.test(focus);
  const forSelf = /我(?:[的这家手]|自己)|自己这|(?:手[里上]|家里)的?[这那]/u.test(focus);
  if (forSelf && (fromSource || forOther)) return {};
  const a = role(left.clause), b = role(right.clause);
  if (!/图|照片|会.{0,3}的那/u.test(focus) && !fromSource && !forOther) {
    if (a !== 'other' && /不对\s*$/u.test(left.clause) && /^\s*(?:实际|其实)是/u.test(right.clause) && !forSelf) {
      return { models: [right.code] };
    }
    if ((/已经会.{0,3}了/u.test(left.clause) && /用的是|拿的是/u.test(right.clause) && !forSelf)
      || (/不对|看错|之前|原先|图|更正/u.test(left.clause)
        && /(?:实际|其实)是|(?:实物|底贴|背标|铭牌).{0,6}(?:写|标)/u.test(right.clause) && !/不|错/u.test(right.clause))) {
      return { prefer: right.code };
    }
    if (/我拿的是/u.test(left.clause) && /看错|报错/u.test(right.clause)) return { prefer: left.code };
  }
  const aimed = fromSource ? 'source' : forOther ? 'other' : 'current';
  if (a === b) return {};
  const better = (own: typeof a, other: typeof b) => {
    if (aimed === 'current' && !forSelf && (!other || other === 'other')) return false;
    return own === aimed || (aimed === 'current' && !own && other === 'discarded');
  };
  if (better(a, b)) return { pair: [left.code, right.code] };
  return better(b, a) ? { pair: [right.code, left.code] } : {};
}

function modelDashes(text: string) {
  // NFKC folds the nonbreaking hyphen into U+2010.
  if (text.search(faqModelDash) === -1) return text;
  return text.replace(faqModelWord, word => {
    const model = word.replace(faqModelDash, '-');
    return faqModel.test(model) ? model : word;
  });
}

function preferFaqModel([wanted, other, topic]: FaqPair, rows: IntakeQueryRow[]) {
  const [first, next] = rows;
  const normalize = topic ? (s: string) => modelDashes(normalizeFaqText(s)) : normalizeFaqText;
  const title = normalize(next.title);
  if (topic) {
    const [subject, action] = topic;
    const parts = title.split(wanted);
    if (parts.length !== 2 || title.match(faqWords)?.includes(other)) return;
    const label = parts[1].trim();
    if (action) {
      const core = label.replace(/频率$/u, '');
      if (!core.endsWith(action) || /\d/u.test(core)) return;
      if (!subject && label !== action + '频率') return;
      if (subject && subject !== label && core !== subject + (action === '洗' ? '清洗' : action)) return;
    } else if (label !== subject) return;
  }
  const paired = title.replace(faqWords, word => word === wanted ? other : word);
  if (paired === title || paired !== normalize(first.title)) return;
  rows[0] = { ...next, rank: 1 };
  rows[1] = { ...first, rank: 2 };
}

function* faqMatchTerms(text: string): Generator<string> {
  const wording = normalizeFaqText(text);
  const normalized = wording.replace(faqQuestionPhrases, ' ');
  // Keep the prompt if stripping weak wording leaves only isolated Han characters.
  if (/^(?:[\s\p{P}]*\p{Script=Han}(?!\p{Script=Han}))+[\s\p{P}]*$/u.test(normalized)) {
    const prompt = wording.replace(faqQuestionPhrases, (_, weak?: string) => weak ?? ' ');
    if (prompt !== normalized) yield prompt.replace(/[\s\p{P}]/gu, '');
  }
  for (const [word] of modelDashes(normalized).matchAll(faqWords)) {
    if (/^\p{Script=Han}/u.test(word)) {
      let previous = '';
      for (const character of word) {
        if (previous) yield previous + character;
        previous = character;
      }
    } else if (!/^.$/u.test(word) && !faqQuestionWords.has(word)) {
      yield word;
    }
  }
}

function reportsModel(text: string, code: string, index: FaqIndex) {
  const brand = modelDashes(text).replace(faqWords, word => word === code ? ' ' : word)
    .replace(/(?:机器|设备|机身|铭牌|贴纸)(?:上)?(?:写|印|标)?的?是|(?:这|那|单)一?[款台个]|查[看询]?(?:一下|下)?|您好|可否|一下|同事|我(?:用)?的?|机型为|能帮|看看|吗|只|就|想|帮|请|在吗|型号[是为]?|款号|已经|刚|确认好?是?|拍清楚了/gu, '')
    .replace(/[\s\p{P}]/gu, '');
  return !brand || index.questions.get(brand.slice(-2))?.some(q => {
    const [name, model] = normalizeFaqText(index.inputs[q.documentIndex].title).split(/\s+/u);
    return name === brand && model && (faqModel.test(model) || compactFaqCode.test(model));
  });
}

function hasFaqMatch({ title, questions, answer }: FaqIndex['inputs'][number], evidence: FaqTopic, all: boolean) {
  if ('action' in evidence) {
    const { action, part, procedure } = evidence;
    if (!procedure) {
      const names = part.split('的'), target = names.pop()!;
      if (/[a-z]/u.test(target)) {
        const compact = (t: string) => t.replace(/[-_.]/gu, '');
        const id = compact(target);
        const actions = [/解绑|解除|取消|移除|删除|忘记/u, /重置|还原|复位|恢复默认/u, /关[闭掉]|禁用|停用|断开|\boff\b/iu,
          /[联连](?:[上到接入网通]|$)|接[通入上到]|绑定|配对|配置|激活|开启|启动|打开|启用|添加|搜[到索]|设置(?![中里页])|\bon\b/iu];
        const intent = (t: string) => actions.findIndex(re => re.test(t));
        const mentions = (t: string) => faqTokens(normalizeFaqText(t).replace(/\p{Dash}/gu, '-')).some(v => compact(v) === id)
          || id === 'bluetooth' && t.includes('蓝牙') || id === 'wifi' && /无线(?:局域网|网络|功能|连接)/u.test(t);
        const denied = (t: string) => /禁止|勿|不|无[法需须权]|未能|失败|限制|没有/u.test(t) && !/处理|排查|解决|修复/u.test(t);
        const operation = (t: string) => intent(/(?:设置|菜单|页面|选项|界面)[?？。\s]*$/u.test(t)
          ? t.replace(/打开|设置/gu, '') : t);
        const topics = [title, ...questions].filter(mentions).flatMap(t => normalizeFaqText(t)
          .replace(faqModelWord, w => faqModel.test(w) ? '' : w).split(/[和与或及、/,;。]/u))
          .map(t => t.split(/怎么|怎样|如何|能否|后/u).at(-1)!.trim())
          .filter(t => !denied(t) && (mentions(t) || /^\p{Script=Han}{1,2}$/u.test(t)));
        const toggle = topics.some(t => t.includes('开关'));
        const other = (t: string) => !mentions(t) && /蓝牙|热点|无线网络|wi-?fi|bluetooth/iu.test(t);
        const clauses = answer.split(/[，。!?；,]|然后|并且?/u).map(t =>
          t.replace(/(?:不[必需用]|无[需须]).*?[即便就也][可能]/u, '').split(/不会|不要|而不/u)[0]);
        const body = clauses.filter((t, i) => !denied(t) && !other(t) && (
          mentions(t) || (toggle || i && mentions(clauses[i - 1])) && (/(?:^|[把将按点击下该此个]|打开|关闭|启用|停用|禁用)开关/u.test(t)
            || id === 'wifi' && /无线(?:功能)?开关/u.test(t))
          || i && mentions(clauses[i - 1]) && /^(?:再次?|点击)?(?:同一?个?|该)?按钮|^再[点按]一次|^(?:打开|关闭)后/u.test(t)));
        const wanted = intent(action === '关' ? '关闭' : action);
        if (wanted < 0) return [...topics, ...body].some(t => t.includes(action));
        return topics.some(t => operation(t) === wanted) || body.some(t => t.split(/[和与或及、/前后且]/u)
          .some(p => !other(p) && operation(p) === wanted
            && p.split(/[把将](?=\s*[\da-z])/iu).slice(1).every(o =>
              o.split(actions[wanted]).some((part, i, parts) => (i === 0 || i < parts.length - 1) && mentions(part)))
            && (mentions(p) || !mentions(t) || intent(p.replace(/(?:[这那此该]一?[个项]?(?:开关|选项|功能)?|它)\s*$/u, '').trim().slice(-2)) === wanted)));
      }
      const fields = [title, ...questions, answer];
      const clean = /清[洗洁理]|擦净/u;
      if (!names.length && clean.test(action) && answer.split(/[。!?；]/u).some(t => t.includes(target) && clean.test(t))) return true;
      return fields.some(t => t.includes(action) && t.includes(target))
        && names.every(n => fields.some(t => t.includes(n.slice(-2))));
    }
    return questions.some(q => {
      const [before, after] = q.replace(/[吗呢?？。!！\s]+$/u, '').split(/(?:怎么|怎样|如何)(?:重新|进行)?/u);
      return (part && (after === action + part || after === part + action)) || after === action && before.split(/[,，。\s]/u).at(-1) === part;
    });
  }
  const multiDoc = 'questionTerms' in evidence;
  const terms = multiDoc ? evidence.questionTerms : evidence;
  const fields = multiDoc ? [title, ...questions] : [title, ...questions, answer];
  if (multiDoc && terms.size > 1) {
    const body = normalizeFaqText(answer);
    if ([...terms].every(term => body.includes(term))) return true;
  }
  const missing = all && !multiDoc ? new Set(terms) : null;
  for (const text of fields) {
    for (const term of faqMatchTerms(text)) {
      if (multiDoc && term === '设备' && terms.size > 1) continue;
      if (missing) missing.delete(term);
      if (missing ? !missing.size : terms.has(term)) return true;
    }
  }
  return false;
}

function faqWording(text: string): string {
  return hash('sha256', text.normalize('NFKC').toLowerCase().trim());
}

function rarestFaqQuestions(questions: FaqIndex['questions'], terms: Iterable<string>): readonly FaqQuestionEvidence[] {
  let rarest: readonly FaqQuestionEvidence[] | undefined;
  for (const term of terms) {
    const postings = questions.get(term);
    if (!postings) return [];
    if (!rarest || postings.length < rarest.length) rarest = postings;
  }
  return rarest ?? [];
}

function prioritizeFaqTopic(hits: ReturnType<PreparedBm25['rank']>, { inputs, questions }: FaqIndex,
  evidence: ReadonlySet<string>, queryText: string) {
  const [topic, ambiguous] = faqTopics.filter(pattern => pattern.test(queryText));
  if (!topic || ambiguous) return hits;
  const knownTerms = [...evidence].filter(term => questions.has(term));
  if (knownTerms.length === 0 || knownTerms.some(term => faqModel.test(term))) return hits;

  const matches = (text: string) => {
    if (!topic.test(text)) return false;
    const terms = new Set(faqMatchTerms(text));
    return knownTerms.every(term => terms.has(term));
  };
  const first = hits.slice(0, 5).findIndex(({ documentIndex }) => {
    const { title, questions } = inputs[documentIndex];
    return matches(title) || questions.some(matches);
  });
  return first <= 0 ? hits : [hits[first], ...hits.slice(0, first), ...hits.slice(first + 1)];
}

function prioritizeFaqHits(hits: ReturnType<PreparedBm25['rank']>, candidate: FaqIndex,
  evidence: ReadonlySet<string>, queryText: string, serviceDocument: number | undefined) {
  if (hits.length === 0) return { hits, promoted: false };
  const rarest = rarestFaqQuestions(candidate.questions, evidence);
  if (rarest.length === 0 && serviceDocument === undefined) {
    return { hits: prioritizeFaqTopic(hits, candidate, evidence, queryText), promoted: false };
  }
  const queryTerms = [...evidence];
  const wording = faqWording(queryText);
  const tiers = new Map<number, number>();
  if (serviceDocument !== undefined) tiers.set(serviceDocument, 1);
  for (const question of rarest) {
    if (!queryTerms.every(term => question.terms.has(term))) continue;
    const tier = question.wording === wording ? 3 : 2;
    tiers.set(question.documentIndex, Math.max(tier, tiers.get(question.documentIndex) ?? 0));
  }
  if (!tiers.size) return { hits, promoted: false };
  return {
    hits: [...hits].sort((a, b) => (tiers.get(b.documentIndex) ?? 0) - (tiers.get(a.documentIndex) ?? 0)),
    promoted: true,
  };
}

function faqIndexFor(snapshot: FaqSnapshot, cached: FaqIndex | null): FaqIndex {
  const { releaseId, contextGeneration, scopes, faq } = snapshot;
  // Keep the synchronous work budget independent of the transport budget.
  if (faq.length > 5000) throw new IntakeUsageError('LIMIT');
  // Row order breaks BM25 ties.
  if (cached?.releaseId === releaseId && cached.contextGeneration === contextGeneration
    && cached.inputs.length === faq.length && isDeepStrictEqual(cached.scopes, scopes)
    && faq.every(({ sourceId, entry }, i) => {
      const input = cached.inputs[i]!;
      let count = 0;
      return input.sourceId === sourceId && input.entryId === entry.businessEntryId
        && input.title === entry.title && input.answer === entry.answerText
        && entry.questions.every(q => !q.active || q.text === input.questions[count++])
        && count === input.questions.length;
    })) return cached;

  let indexBytes = 0;
  const inputs = faq.map(({ sourceId, entry: { title, answerText: answer, businessEntryId: entryId, questions } }) => {
    const active = questions.filter(q => q.active).map(q => q.text);
    indexBytes += Buffer.byteLength(title + answer + active.join('\n'));
    return { sourceId, entryId, title, questions: active, answer };
  });
  if (indexBytes > 2 * 1024 * 1024) throw new IntakeUsageError('LIMIT');

  const index = prepareBm25(inputs.map(({ title, questions, answer }, i) => ({
    id: String(i).padStart(8, '0'),
    fields: [{ name: 'question', text: [title, ...questions].join('\n') }, { name: 'answer', text: answer }],
  })), characterUnigramBigramTerms, {
    k1: 1.2,
    b: 0.75,
    fieldWeights: [{ field: 'question', weight: 3 }, { field: 'answer', weight: 1 }],
  });
  const questions = new Map<string, FaqQuestionEvidence[]>();
  for (const [documentIndex, input] of inputs.entries()) {
    for (const text of [input.title, ...input.questions]) {
      const terms = new Set(faqMatchTerms(text));
      if (terms.size === 0) continue;
      const question = { documentIndex, terms, wording: faqWording(text) };
      for (const term of terms) {
        const postings = questions.get(term);
        if (postings) postings.push(question);
        else questions.set(term, [question]);
      }
    }
  }
  const seenPrefixes = new Set<string>();
  const compactPrefixes = new Set<string>();
  for (const term of questions.keys()) {
    const prefix = compactFaqCode.exec(term)?.[1];
    if (!prefix) continue;
    if (seenPrefixes.has(prefix)) compactPrefixes.add(prefix);
    seenPrefixes.add(prefix);
  }
  return { releaseId, contextGeneration, scopes, inputs, index, questions, compactPrefixes };
}

/** One Query window's context. Discovery is a menu, never a qualification.
 * Every search obtains a fresh complete qualified snapshot. Only the displayed
 * Top 3 keys may copy, and the catalog rechecks server authority before writing. */
export class ContentIntakeQuery {
  private readonly usage: ContentIntakeUsage;
  private readonly sopUsage: ContentIntakeUsage | null;
  private readonly sopCandidates?: SopCandidateSearch;
  private readonly unsubscribe: () => void;
  private generation = 0;
  private discovery: AbortController | null = null;
  private copyRequest: AbortController | null = null;
  private context: IntakeQueryView = emptyIntakeQueryContext();
  private faqMenuError: IntakeUsageError | null = null;
  private shown: { catalog: IntakeCatalog; keys: Set<string>; contextId: string } | null = null;
  private faqIndex: FaqIndex | null = null;
  private menuDeadline = 0;
  private namesDeadline = 0;
  private epoch: number;
  private disposed = false;
  private listeners = new Set<(event: IntakeQueryInvalidationEvent) => void>();
  constructor(private readonly session: IntakeUsageSession, writeClipboard: (text: string) => void,
    sopDiscovery = false,
    candidates?: { publish: (event: IntakeSopCandidatesEvent) => void; open: OpenSopCandidate }) {
    this.epoch = session.view().sessionEpoch;
    this.usage = new ContentIntakeUsage(session, writeClipboard);
    this.sopUsage = sopDiscovery
      ? new ContentIntakeUsage(session, () => { throw new IntakeUsageError('FORBIDDEN'); })
      : null;
    if (candidates) {
      this.sopCandidates = new SopCandidateSearch(session, signal => this.qualifySop(signal), candidates.publish, candidates.open);
    }
    this.usage.subscribe(event => {
      if (event === 'updated') return;
      const affected = this.shown;
      this.copyRequest?.abort(); this.copyRequest = null;
      this.shown = null;
      this.faqIndex = null;
      // A refresh failure is returned to its caller; expiry of an older catalog
      // must not be attributed to a replacement search that has not completed.
      if (affected) for (const listener of this.listeners) listener({ reason: event, contextId: affected.contextId });
    });
    this.unsubscribe = session.subscribe(() => {
      const current = session.view();
      if (!current.signedIn || current.sessionEpoch !== this.epoch) {
        this.epoch = current.sessionEpoch; this.discovery?.abort(); this.discovery = null; this.cancel(); this.context = emptyIntakeQueryContext();
      }
    });
  }
  subscribe(listener: (event: IntakeQueryInvalidationEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  cancel() {
    this.generation++;
    this.sopCandidates?.cancel();
    this.copyRequest?.abort(); this.copyRequest = null;
    this.usage.cancelRefresh(); this.shown = null;
  }
  async access(shopId?: string): Promise<IntakeQueryView> {
    this.cancel();
    this.faqIndex = null;
    const previous = this.context; this.context = emptyIntakeQueryContext();
    this.discovery?.abort();
    const controller = new AbortController(); this.discovery = controller;
    const { signal } = controller;
    const startedAt = Date.now(), started = performance.now();
    const check = () => {
      if (this.disposed || signal.aborted || this.discovery !== controller) throw new IntakeUsageError('STALE');
    };
    try {
      const [faqAccessResult, sopAccessResult] = await Promise.allSettled([
        loadIntakeAccess(this.session, signal),
        this.sopUsage ? loadIntakeAccess(this.session, signal, 'sop') : null,
      ]);
      check();
      const faqAccess = faqAccessResult.status === 'fulfilled' ? faqAccessResult.value : null;
      const sopAccess = sopAccessResult.status === 'fulfilled' ? sopAccessResult.value : null;
      const access = [faqAccess, sopAccess].filter(result => result !== null).filter(result => result.shops.length > 0);
      const shops = [...new Set(access.flatMap(result => result.shops))].sort();
      if (shops.length > 5000) throw new IntakeUsageError('LIMIT');
      const selected = shopId ?? previous.shopId ?? (shops.length === 1 ? shops[0]! : null);
      if (shops.length === 0 || (selected !== null && !shops.includes(selected))) {
        if (faqAccessResult.status === 'rejected') throw faqAccessResult.reason;
        if (sopAccessResult.status === 'rejected') throw sopAccessResult.reason;
        throw new IntakeUsageError('NO_GRANT');
      }

      const validUntil = Math.min(...access.map(result => Date.parse(result.validUntil)));
      this.menuDeadline = started + Math.max(0, validUntil - startedAt);
      const [faqMenuResult, sopMenuResult] = await Promise.allSettled([
        selected !== null && faqAccess?.shops.includes(selected)
          ? loadIntakeVocabulary(this.session, faqAccess, selected, signal) : null,
        selected !== null && sopAccess?.shops.includes(selected)
          ? loadIntakeVocabulary(this.session, sopAccess, selected, signal, 'sop') : null,
      ]);
      check();
      const faqMenu = faqMenuResult.status === 'fulfilled' ? faqMenuResult.value : null;
      const sopMenu = sopMenuResult.status === 'fulfilled' ? sopMenuResult.value : null;
      if (selected !== null && !faqMenu && !sopMenu) {
        if (faqMenuResult.status === 'rejected') throw faqMenuResult.reason;
        if (sopMenuResult.status === 'rejected') throw sopMenuResult.reason;
        throw new IntakeUsageError('NO_GRANT');
      }
      if (Date.now() >= validUntil || performance.now() >= this.menuDeadline) throw new IntakeUsageError('EXPIRED');

      // Directory names are usable only as a complete projection of the shared shop list.
      const names = access.find(result => result.shopNames?.length === shops.length
        && result.shopNamesValidUntil && Date.now() < Date.parse(result.shopNamesValidUntil)
        && (result.shopNamesDeadline ?? 0) > performance.now());
      this.namesDeadline = names?.shopNamesDeadline ?? 0;
      const namesUntil = names?.shopNamesValidUntil;
      const selection = { productIds: [], scenarioIds: [] };
      if (selected !== null && faqMenu) this.usage.select({ shopId: selected, ...selection });
      if (selected !== null && sopMenu) this.sopUsage?.select({ shopId: selected, ...selection });
      const faqFailure: unknown = faqMenuResult.status === 'rejected' ? faqMenuResult.reason
        : faqAccessResult.status === 'rejected' ? faqAccessResult.reason : null;
      this.faqMenuError = faqMenu ? null : faqFailure instanceof IntakeUsageError ? faqFailure
        : new IntakeUsageError(faqFailure ? 'UNAVAILABLE' : 'NO_GRANT');
      this.context = {
        ...emptyIntakeQueryContext(), ...faqMenu, shops, shopId: selected, validUntil: new Date(validUntil).toISOString(),
        shopNames: names?.shopNames ?? [],
        shopNamesValidUntil: namesUntil ? new Date(Math.min(Date.parse(namesUntil), Date.now() + this.namesDeadline - performance.now())).toISOString() : null,
        ...(this.sopUsage ? { workflow: { faqAvailable: faqMenu !== null, filters: sopMenu && { ...sopMenu, ...selection } } } : {}),
      };
      return structuredClone(this.context);
    } finally { if (this.discovery === controller) this.discovery = null; }
  }
  selectConditions(request: IntakeQueryConditionRequest): IntakeQueryView {
    this.cancel();
    const shopId = this.assertMenu();
    if (!isIntakeQueryConditionRequest(request)) throw new IntakeUsageError('FORBIDDEN');
    const sop = 'purpose' in request;
    const workflow = this.context.workflow;
    const menu = sop ? workflow?.filters : this.faqMenuError ? null : this.context;
    if (!menu || request.productIds.some(id => !menu.products.some(option => option.id === id))
      || request.scenarioIds.some(id => !menu.scenarios.some(option => option.id === id))) throw new IntakeUsageError('FORBIDDEN');
    const selection = { productIds: [...request.productIds].sort(), scenarioIds: [...request.scenarioIds].sort() };
    const namesExpired = performance.now() >= this.namesDeadline
      || (this.context.shopNamesValidUntil && Date.now() >= Date.parse(this.context.shopNamesValidUntil));
    if (sop) {
      this.sopUsage?.select({ shopId, ...selection });
      this.context = { ...this.context, workflow: { faqAvailable: workflow?.faqAvailable ?? false, filters: { ...menu, ...selection } } };
    } else {
      this.usage.select({ shopId, ...selection });
      this.context = { ...this.context, ...selection };
    }
    if (namesExpired) this.context = { ...this.context, shopNames: [], shopNamesValidUntil: null };
    return structuredClone(this.context);
  }
  private assertMenu(): string {
    if (this.disposed || this.discovery || !this.context.shopId) throw new IntakeUsageError('FORBIDDEN');
    if (!this.context.validUntil || Date.now() >= Date.parse(this.context.validUntil) || performance.now() >= this.menuDeadline) {
      throw new IntakeUsageError('EXPIRED');
    }
    return this.context.shopId;
  }
  /** Uses this Query owner's selection without sharing its FAQ display handles. */
  async qualifySop(signal: AbortSignal) {
    this.assertMenu();
    const context = this.context;
    const menuDeadline = this.menuDeadline;
    const menuValidUntil = Date.parse(context.validUntil ?? '');
    if (this.sopUsage && !context.workflow?.filters) throw new IntakeUsageError('NO_GRANT');
    const qualification = await (this.sopUsage ?? this.usage).qualify(signal, 'sop');
    const isCurrent = () => !this.disposed && !this.discovery && this.context === context
      && Date.now() < menuValidUntil && performance.now() < menuDeadline && qualification.isCurrent();
    if (!isCurrent()) throw new IntakeUsageError('STALE');
    return { ...qualification, isCurrent, menuDeadline, menuValidUntil };
  }
  async search(queryText: string, contextId: string = randomUUID()): Promise<IntakeSearchOutcome> {
    this.cancel();
    const generation = this.generation;
    try {
      this.assertMenu();
      if (!this.sopUsage || this.context.workflow?.filters) void this.sopCandidates?.discover(queryText, contextId);
      if (this.faqMenuError) throw this.faqMenuError;
      const catalog = await this.usage.refresh();
      if (this.disposed || generation !== this.generation) throw new IntakeUsageError('STALE');
      const snapshot = catalog.read();
      if (!snapshot) throw new IntakeUsageError('EXPIRED');
      // The new catalog now owns the expiry event. Drop the older index if this
      // search is interrupted before publishing its replacement.
      const cached = this.faqIndex;
      this.faqIndex = null;
      const candidate = faqIndexFor(snapshot, cached);
      const evidence = new Set(faqMatchTerms(queryText));
      const query = normalizeFaqText(queryText);
      const withoutOrders = query.replace(faqOrderCode, ' ');
      if (withoutOrders !== query) {
        const standalone = new Set(faqMatchTerms(withoutOrders));
        for (const term of evidence) {
          if (!standalone.has(term) && (compactFaqCode.test(term) || faqModel.test(term))) evidence.delete(term);
        }
      }
      const wrongItem = faqWrongItem.test(withoutOrders.split(faqTopicShift).at(-1)!);
      const { models, topic: selectedTopic, detail, document, excluded: denied, separate, checkTopic, joint, pair, prefer, unresolved } = selectFaqModel([...evidence], withoutOrders, candidate, snapshot.faq, wrongItem);
      const line = models.length === 1 && [...withoutOrders.matchAll(/(\p{Script=Han}{2,5})\s+([a-z]+\d+[a-z]*)/gu)]
        .find(([, , code]) => code === models[0])?.[1];
      const identifiers = line && candidate.questions.get(line.slice(-2))?.some(({ documentIndex }) =>
        candidate.inputs[documentIndex].title.startsWith(line + ' ')) ? [...models, ...faqMatchTerms(line)] : models;
      const excluded = denied
        ? new Set(denied.flatMap(code => candidate.questions.get(code)?.map(q => q.documentIndex) ?? [])) : null;
      const matching = separate
        ? models.flatMap(code => candidate.questions.get(code) ?? [])
        : rarestFaqQuestions(candidate.questions, identifiers).filter(q => identifiers.every(term => q.terms.has(term)));
      const modelDocuments = models.length
        ? new Set(document === undefined ? matching.map(q => q.documentIndex) : [document]) : null;
      const request = faqQueryFocus(query.replace(/([?。!])\s*请问(?:是否|可不)?(?:能否|可以|能不能|能)?(?:给我)?(?:发|告诉|提供|说)(?:给我|我|一下|下|操作|说明|步骤|吗|呢){0,5}[?。!]?$/u, '$1'));
      const mentioned = [...evidence].filter(term => faqModel.test(term) || compactFaqCode.test(term));
      const report = mentioned.length === 1 && modelDocuments?.size !== 1 && reportsModel(withoutOrders, mentioned[0], candidate);
      const fragment = !mentioned.length && faqIncompleteModel.test(withoutOrders);
      if (fragment) for (const t of evidence) {
        if (!candidate.questions.has(t) || /^(?:型号|机型|款号|字母|\d+)$/u.test(t)) evidence.delete(t);
      }
      let hits = evidence.size === 0 || modelDocuments?.size === 0 || report || unresolved ? []
        : candidate.index.rank(characterUnigramBigramTerms(queryText),
          documentIndex => (modelDocuments === null || modelDocuments.has(documentIndex)) && !excluded?.has(documentIndex));
      const service = modelDocuments === null ? faqService(request) : undefined;
      const serviceHit = service ? hits.slice(0, 16).find(({ documentIndex }) => {
        const { title, questions } = candidate.inputs[documentIndex]!;
        return [title, ...questions].some(text => faqService(normalizeFaqText(text), service) === service);
      }) : undefined;
      const purchase = models.length > 0 && /[这订]单买/u.test(request);
      const deniedShortage = /^(?:我|并)?不是(?:订单|买了)[^,。!?;]*只收到[^,。!?;]{1,6}要拍(?:什么|哪些|照|几张)(?:照片)?[。!?]?$/u.test(request);
      const attributes = requestedFaqAttributes(purchase ? request.replace(/[这订]单买/gu, '买') : request, wrongItem);
      if (detail) attributes.push(detail);
      const inventory = attributes.includes(stock) && !/配送|发货|出库|送货|送达/u.test(query)
        && /^[^,。!?;]*(?:有没有货|(?:有货|库存|补货|缺货)[吗么呢])[。!?]?$/u.test(request.trim());
      const item = (attributes.includes(unused) || attributes.includes(priorUse))
        && /^这[个款件台只](\p{Script=Han}{2,8}?)(?:没|未|已)?(?:试用|使用|用)过(?:怎么|如何|能|可以)?退货[吗么]?[。!?]?$/u.exec(request)?.[1];
      let match = modelDocuments === null ? evidence : (selectedTopic ?? null);
      const compare = separate ? attributes.every(attr => faqParts.includes(attr))
        : models.length > 1 && (faqComparative.test(request) || faqModelComparison.test(request));
      if (!selectedTopic && models.length && !wrongItem && (checkTopic || compare || models.length === 1 && /订单|这单/u.test(withoutOrders))) {
        const asked = request.split(/[,。!?;]+/u)
          .map(part => part.trim().replace(/^(?:麻烦|请(?:帮忙)?|能给我|方便)?(?:说下|讲讲|教我|指点一下|告诉我|回复一下|解释一下)/u, ''))
          .filter(part => part && !/^(?:(?:能否|请|麻烦)?(?:分别|各自)(?:说明|告诉我|列出|回答|说下|讲讲|说说|介绍)(?:一下)?$|我?想.{0,4}(?:是否|是不是)(?:一致|相同|一样)$|请各报|感谢|越详细|不方便时|(?:请|麻烦|能给我).{0,6}详细(?:步骤|流程))/u.test(part)).at(-1) ?? '';
        const topic = [...faqMatchTerms(asked.replace(/过滤网|一下|这个型号|款式|两款|这[个款台单]|订单|什么|多久|操作|该如何/gu, ' ')
          .replace(/(清洗|清理)(?=\p{Script=Han})/gu, '$1 '))]
          .filter(term => !faqModel.test(term) && !compactFaqCode.test(term) && !(separate && faqParts.some(part => part.test(term))));
        if (topic.length) match = new Set(topic);
      }
      if (models.length === 1 && mentioned.length === 1 && modelDocuments?.size) {
        const dashed = faqModel.test(models[0]);
        if (!match && modelDocuments.size > 1) {
          const action = dashed && /的\p{Script=Han}{2,}能(\p{Script=Han}{2})吗\??$/u.exec(request);
          const terms = faqMatchTerms(queryText.replace(/(?:怎么|怎样|如何)(\p{Script=Han}{2})(?=\p{Script=Han}{2})/gu, '$1 '));
          const topics = new Set([...terms].filter(t => !identifiers.includes(t)));
          if (action) match = new Set([action[1]]);
          else if (topics.size === 1 || topics.size && matching.some(q => [...topics].every(t => q.terms.has(t)))) match = topics;
        }
        if (!wrongItem && dashed) {
          const focused = request.split(/[。!?;]+/u).reverse().find(part => faqInquiry.test(part)) ?? request;
          const operation = /^(?:[\w.\p{Dash}]+\s*)?\s*(?:的|这台)?(\p{Script=Han}{2})(?:怎么|怎样|如何|有没有)(\p{Script=Han}{2})(?:功能)?[吗呢么]?[?.。!]*$/u.exec(focused.trim());
          const named = /(?:怎么|怎样|如何|能否)(\p{Script=Han}{1,2})\s*([a-z\d]*[a-z][a-z\d._-]*)\s*(?:网络|模块)?[吗呢么]?[?.。!]*$/u.exec(focused.trim().replace(/\p{Dash}/gu, '-'));
          if (named) {
            const wording = new Set([faqWording(query), faqWording(query.replace(/[?.!。]+$/u, ''))]);
            const exact = new Set(matching.filter(q => wording.has(q.wording)).map(q => q.documentIndex));
            if (exact.size) hits = hits.filter(h => exact.has(h.documentIndex));
            else {
              const prior = match;
              const topic = { action: named[1], part: named[2], procedure: false };
              hits = hits.filter(h => hasFaqMatch(candidate.inputs[h.documentIndex], topic, false));
              const literal = prior && hits.filter(h => hasFaqMatch(candidate.inputs[h.documentIndex], prior, false));
              if (literal?.length) hits = literal;
            }
            match = null;
          } else if (operation && (!match || matching.some(q => q.terms.has(operation[1]) && q.terms.has(operation[2])))) {
            match = { action: operation[2], part: operation[1], procedure: false };
          } else if (!match && modelDocuments.size > 1) match = { questionTerms: new Set([...faqMatchTerms(request
            .replace(/[把将]([^,。!?;]+?)(\p{Script=Han}{2})(?=[。!?;]|$)/gu, '$1 $2')
            .replace(/删掉|删除|取消(?=.{1,8}配对)/gu, '清除').replace(/把|将|之前|以前|先前|原来|重新|已有|(?:设备上|已)保存|[从到在往向]?(?:哪[里儿边个些种处]?|何处)/gu, ' '))]
            .filter(term => !identifiers.includes(term) && !/^\d+$/u.test(term))) };
        }
      }
      const skipWrong = !wrongItem && (joint || separate || excluded
        || models.length > 1 && /用[^,。!?;]*那[只个款台][^,。!?;]+吗\??$/u.test(request));
      const packaging = questionPackagingState(queryText);
      const rows: IntakeQueryRow[] = [];
      const ranked = prioritizeFaqHits(hits, candidate, evidence, queryText, serviceHit?.documentIndex);
      let ordered = ranked.hits;
      if (prefer && !service && !ranked.promoted) {
        const docs = new Set(candidate.questions.get(prefer)?.map(q => q.documentIndex));
        ordered = [...ordered].sort((a, b) => Number(docs.has(b.documentIndex)) - Number(docs.has(a.documentIndex)));
      }
      for (const hit of ordered) {
        const { entry, key } = snapshot.faq[hit.documentIndex]!;
        if (fragment) {
          const { title, questions, answer } = candidate.inputs[hit.documentIndex];
          const fields = modelDashes(normalizeFaqText([title, ...questions, answer].join('。')))
            .replace(/以[^,。!?;]*为例|(?:例如|比如|举例)[^,。!?;]*/gu, ' ');
          if (!/(?<!不是|非|不)(?:所有|各|全部?|任何)(?:型号|机型|产品|款式)(?:均|都|皆|通用|可)/u.test(answer) && faqTokens(fields).some(t => faqModel.test(t) || compactFaqCode.test(t))) continue;
        }
        if (skipWrong && faqWrongItem.test(entry.title)) continue;
        if (attributes.length > 0) {
          const texts = [entry.title, entry.answerText, ...candidate.inputs[hit.documentIndex]!.questions].map(normalizeFaqText);
          if (item && entry.applicabilityNote === item + '除外') continue;
          if (inventory && !stock.test(texts[0]) && !stock.test(texts[1])
            && /(?:^|\s)(?:仅|只)(?:说明|涉及|介绍|提供)[^,。!?;]{0,24}(?:发货|出库|配送|发出)(?:日期|时间|时效)[。.]?$/u.test(texts[1])) continue;
          if (!texts.includes(query.trim()) && attributes.some(attribute => !texts.some(text => attribute.test(text)))) continue;
        }
        if (match && hit !== serviceHit && !hasFaqMatch(candidate.inputs[hit.documentIndex], match, fragment || purchase || deniedShortage)) continue;
        if (packaging !== 'unknown' && conflictsWithPackaging(packaging, entry)) continue;
        rows.push({ kind: 'intake', key, rank: (rows.length + 1) as 1 | 2 | 3, title: entry.title,
          answerText: entry.answerText, applicabilityNote: entry.applicabilityNote, riskNote: entry.riskNote,
          releaseId: snapshot.releaseId, validUntil: snapshot.validUntil });
        if (rows.length === 3) break;
      }
      if (conflictingLimits(withoutOrders, rows)) rows.length = 0;
      if (pair && !service && !ranked.promoted && rows.length > 1) preferFaqModel(pair, rows);
      // Yield so already-queued cancellation/session/expiry signals take effect.
      await new Promise<void>(resolve => setImmediate(resolve));
      if (this.disposed || generation !== this.generation) throw new IntakeUsageError('STALE');
      if (!catalog.isLive()) throw new IntakeUsageError('EXPIRED');
      this.faqIndex = candidate;
      this.shown = { catalog, keys: new Set(rows.map(row => row.key)), contextId };
      return snapshot.faq.length === 0 ? { rows: [], emptyScope: true } : { rows };
    } catch (error) {
      if (generation === this.generation) this.faqIndex = null;
      throw error;
    }
  }
  openSopCandidate(key: string) {
    if (!this.sopCandidates) throw new IntakeUsageError('UNAVAILABLE');
    return this.sopCandidates.select(key);
  }
  async copy(key: string) {
    const shown = this.shown;
    if (!shown?.keys.has(key)) throw new IntakeUsageError('STALE');
    this.copyRequest?.abort();
    const controller = new AbortController(); this.copyRequest = controller;
    try {
      return await shown.catalog.copy(key, { signal: controller.signal,
        stillShown: () => this.shown === shown && shown.keys.has(key) && this.copyRequest === controller });
    } finally { if (this.copyRequest === controller) this.copyRequest = null; }
  }
  dispose() { this.disposed = true; this.discovery?.abort(); this.discovery = null; this.cancel(); this.unsubscribe(); this.usage.dispose(); this.sopUsage?.dispose(); this.listeners.clear(); }
}
