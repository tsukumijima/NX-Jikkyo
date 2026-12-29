
// day.js に毎回プラグインやタイムゾーンを設定するのが面倒かつ嵌まりポイントが多いので、ここでエクスポートする day.js を使う
// ややこしすぎるので NX-Jikkyo 内ではブラウザのタイムゾーンに関わらず、常に Asia/Tokyo として扱う
// ref: https://github.com/iamkun/dayjs/issues/1227#issuecomment-917720826
// ref: https://zenn.dev/taigakiyokawa/articles/20221122-dayjs-timezone

import dayjsOriginal from 'dayjs';
import ja from 'dayjs/locale/ja';
import isBetween from 'dayjs/plugin/isBetween';
import isSameOrAfter from 'dayjs/plugin/isSameOrAfter';
import isSameOrBefore from 'dayjs/plugin/isSameOrBefore';
import utc from 'dayjs/plugin/utc';

import type { ConfigType, Dayjs, OptionType, PluginFunc } from 'dayjs';

// JST (UTC+9) の UTC からのオフセット
// 日本には夏時間がないため、Asia/Tokyo は常にこの固定オフセットで表せる
const JST_OFFSET_MINUTES = 9 * 60;
const JST_OFFSET_MILLISECONDS = JST_OFFSET_MINUTES * 60 * 1000;

// 過去ログ検索・再生などで渡されるタイムゾーン指定のない日時文字列のパターン
const LOCAL_DATETIME_PATTERN = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?$/;
const COMPACT_DATETIME_PATTERN = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/;
const LOCAL_DATE_PATTERN = /^(\d{4}-\d{2}-\d{2})$/;

// day.js が内部で保持している値のうち、JST 固定プラグインが参照するもの
// $d は内部の Date オブジェクト、$x はプラグイン向けの拡張領域で、add() や startOf() で生成される新しいインスタンスにも引き継がれる
type DayjsInternal = Dayjs & {
    $d: Date;
    $x: { $jst?: boolean };
};

/**
 * ブラウザのタイムゾーンに関わらず、日時を常に JST の暦で扱うための day.js プラグイン
 * JST のインスタンスは UTC モードで内部の Date を9時間進めて保持し、UTC の getter で JST の年月日・時刻を読む
 * UTC には夏時間がないため、startOf('day') や hour(4) などの暦の計算はブラウザがどのタイムゾーンでも JST どおりになる
 * 絶対時刻 (valueOf() とそれを使う toDate()・比較・diff()) とオフセット表記 (format('Z')) だけを補正して元に戻す
 */
const jstPlugin: PluginFunc = (_option, dayjsClass) => {
    const proto = dayjsClass.prototype;

    // 内部の Date は9時間進めてあるため、絶対時刻を返すときは差し引く
    const oldValueOf = proto.valueOf;
    proto.valueOf = function(this: DayjsInternal) {
        if (this.$x.$jst === true) {
            return this.$d.getTime() - JST_OFFSET_MILLISECONDS;
        }
        return oldValueOf.call(this);
    };

    // day.js 本体の startOf() / endOf() は toDate('s') で得た Date に setUTCHours() などを適用して暦の境界を求める
    // この内部向けの呼び出しにだけ9時間進めた Date を返し、UTC の getter で JST の暦として計算させる
    // 引数なしの toDate() は valueOf() を経由して絶対時刻の Date を返す
    const oldToDate = proto.toDate;
    proto.toDate = function(this: DayjsInternal, ...args: unknown[]) {
        if (this.$x.$jst === true && args[0] === 's') {
            return new Date(this.$d.getTime());
        }
        return (oldToDate as (...args: unknown[]) => Date).apply(this, args);
    };

    // utc プラグインは UTC モードのインスタンスに 0 を返すため、JST のインスタンスでは +09:00 を返す
    // format() の 'Z' / 'ZZ' もこの値からオフセット表記を作る
    const oldUtcOffset = proto.utcOffset;
    proto.utcOffset = function(this: DayjsInternal, ...args: Parameters<Dayjs['utcOffset']>) {
        if (this.$x.$jst === true && args[0] === undefined) {
            return JST_OFFSET_MINUTES;
        }
        return oldUtcOffset.apply(this, args);
    } as Dayjs['utcOffset'];

    // utc プラグインは UTC モードのインスタンスの既定の書式を末尾 Z 固定にするため、JST のインスタンスでは +09:00 付きにする
    const oldFormat = proto.format;
    proto.format = function(this: DayjsInternal, template?: string) {
        if (this.$x.$jst === true && template === undefined) {
            return oldFormat.call(this, 'YYYY-MM-DDTHH:mm:ssZ');
        }
        return oldFormat.call(this, template);
    };
};

dayjsOriginal.extend(isBetween);
dayjsOriginal.extend(isSameOrAfter);
dayjsOriginal.extend(isSameOrBefore);
dayjsOriginal.extend(utc);
dayjsOriginal.extend(jstPlugin);
dayjsOriginal.locale(ja);

export const dayjs = (date?: ConfigType): Dayjs => {
    // 以前は dayjsOriginal(date).tz() で Asia/Tokyo に変換していたが、dayjs.tz() があまりにもクッソ遅いことが判明したので使わないことにした
    // dayjs.tz() を使わないようにするだけで低スペ端末でのパフォーマンスが大幅に向上した…
    // その後しばらくはブラウザのタイムゾーンのまま扱っていたが、海外から日本のサーバーに接続すると番組の時刻や過去ログの範囲が現地時刻でずれてしまう
    // そこで、計算の軽い JST 固定プラグインのインスタンスを返すようにしている
    // すでに JST のインスタンスであれば、そのまま複製して返す (二重に9時間進めないため)
    if (dayjsOriginal.isDayjs(date) && (date as DayjsInternal).$x.$jst === true) {
        return date.clone();
    }
    // 過去ログのフォーム入力や URL の14桁日時など、タイムゾーン表記のない文字列は常に JST として解釈する
    let normalized_date: ConfigType | undefined = date;
    if (typeof date === 'string') {
        const local_datetime_match = LOCAL_DATETIME_PATTERN.exec(date);
        if (local_datetime_match !== null) {
            normalized_date = `${local_datetime_match[1]}T${local_datetime_match[2]}:${local_datetime_match[3] ?? '00'}+09:00`;
        } else {
            const compact_datetime_match = COMPACT_DATETIME_PATTERN.exec(date);
            if (compact_datetime_match !== null) {
                normalized_date = `${compact_datetime_match[1]}-${compact_datetime_match[2]}-${compact_datetime_match[3]}T${compact_datetime_match[4]}:${compact_datetime_match[5]}:${compact_datetime_match[6]}+09:00`;
            } else {
                const local_date_match = LOCAL_DATE_PATTERN.exec(date);
                if (local_date_match !== null) {
                    normalized_date = `${local_date_match[1]}T00:00:00+09:00`;
                }
            }
        }
    }
    // まず通常どおりパースして絶対時刻を確定させてから、9時間進めた UTC モードのインスタンスを作る
    // サーバーから返される日時はすべて +09:00 付きの ISO 8601 文字列なので、ブラウザのタイムゾーンに関わらず同じ絶対時刻になる
    // 不正な日時は NaN のまま渡り、isValid() が false のインスタンスになる
    const timestamp = dayjsOriginal(normalized_date).valueOf();
    return dayjsOriginal(timestamp + JST_OFFSET_MILLISECONDS, {utc: true, x: {$jst: true}} as OptionType);
};
export { dayjsOriginal };


// 共通ユーティリティをデフォルトとしてインポート
import Utils from '@/utils/Utils';
export default Utils;

// Utils フォルダ配下のユーティリティを一括でインポートできるように
export * from '@/utils/ChannelUtils';
export * from '@/utils/CommentUtils';
export * from '@/utils/PlayerUtils';
export * from '@/utils/ProgramUtils';
